"use server";

import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/server/db";
import { senderIdentities } from "@/server/db/schema";
import { authorize } from "@/server/auth/context";
import { getEffectiveConfig } from "@/server/domain/app-config";
import { SENDER_DOCUMENT_KINDS } from "@/server/domain/sender-document-rules";
import { attachSenderDocument, removeSenderDocument } from "@/server/domain/sender-documents";
import { applyForSender } from "@/server/domain/senders";
import { recordAudit } from "@/server/audit";
import { checkRateLimit } from "@/server/security/rate-limit";
import { demoFeaturesEnabled } from "@/server/env";
import { isUuid } from "@/server/uuid";
import { enServerText } from "@/i18n/locales/en-server-text";

/**
 * Sender identity applications.
 *
 * A customer applies; a platform admin decides. The customer can never approve
 * their own sender, and `supportsInboundReplies` is not theirs to set either —
 * whether a sender can receive replies is a fact about the network route, and
 * claiming it wrongly would let the product tell recipients to reply STOP into
 * a void.
 */

export type SenderResult = { ok: boolean; message: string };

/** `senderId` is what the form attaches the application's papers to. */
export type SenderApplicationResult = SenderResult & { senderId?: string };

/** Alphanumeric sender IDs, the shape networks generally accept. */
const schema = z.object({
  value: z
    .string()
    .trim()
    .min(3, enServerText.senderIdTooShort)
    .max(11, enServerText.senderIdTooLong)
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9 ]*[A-Za-z0-9]$/,
      enServerText.senderIdCharacters,
    ),
  evidenceNote: z
    .string()
    .trim()
    .min(20, enServerText.explainSenderId)
    .max(1000),
});

export async function applyForSenderAction(formData: FormData): Promise<SenderApplicationResult> {
  const auth = await authorize("sender.apply");
  if (!auth.ok) return { ok: false, message: auth.error.message };

  const parsed = schema.safeParse({
    value: String(formData.get("value") ?? ""),
    evidenceNote: String(formData.get("evidenceNote") ?? ""),
  });
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? enServerText.applicationNotValid };
  }

  const value = parsed.data.value.toUpperCase();
  const senderId = await applyForSender({
    organizationId: auth.ctx.org.organizationId,
    userId: auth.ctx.user.id,
    value,
    evidenceNote: parsed.data.evidenceNote,
  });
  if (!senderId) return { ok: false, message: enServerText.alreadyApplied(value) };

  revalidatePath("/app/settings/senders");
  return { ok: true, message: enServerText.senderSubmitted(value), senderId };
}

/**
 * Attaches one paper to an application that is waiting for review.
 *
 * One file per request: a letter, a certificate and two IDs together would
 * pass the 4.5 MB a request may be on Vercel.
 */
export async function attachSenderDocumentAction(formData: FormData): Promise<SenderResult> {
  const auth = await authorize("sender.apply");
  if (!auth.ok) return { ok: false, message: auth.error.message };
  const { organizationId } = auth.ctx.org;

  const limit = await checkRateLimit("document", organizationId);
  if (!limit.allowed) return { ok: false, message: limit.message };

  const parsed = z
    .object({ senderId: z.string().uuid(), kind: z.enum(SENDER_DOCUMENT_KINDS) })
    .safeParse({ senderId: formData.get("senderId"), kind: formData.get("kind") });
  const file = formData.get("file");
  if (!parsed.success || !(file instanceof File) || file.size === 0) {
    return { ok: false, message: enServerText.chooseDocument };
  }

  const { maxUploadBytes } = await getEffectiveConfig();
  if (file.size > maxUploadBytes) {
    return {
      ok: false,
      message: enServerText.uploadTooLarge(String(Math.round(maxUploadBytes / 1024 / 1024))),
    };
  }

  const outcome = await attachSenderDocument({
    organizationId,
    userId: auth.ctx.user.id,
    ...parsed.data,
    filename: file.name,
    bytes: Buffer.from(await file.arrayBuffer()),
  });
  if (!outcome.ok) return outcome;

  revalidatePath("/app/settings/senders");
  return { ok: true, message: enServerText.documentAttached };
}

/** Takes a paper off an application that is still waiting for review. */
export async function removeSenderDocumentAction(documentId: string): Promise<SenderResult> {
  const auth = await authorize("sender.apply");
  if (!auth.ok) return { ok: false, message: auth.error.message };
  if (!isUuid(documentId)) return { ok: false, message: enServerText.documentGone };

  const outcome = await removeSenderDocument({
    organizationId: auth.ctx.org.organizationId,
    userId: auth.ctx.user.id,
    documentId,
  });
  if (!outcome.ok) return outcome;

  revalidatePath("/app/settings/senders");
  return { ok: true, message: enServerText.documentRemoved };
}

/**
 * Demo-only shortcut so the mock environment can be exercised end to end
 * without a second person logging in as an admin. Never available in LIVE, and
 * it still goes through the same status field the admin decision writes.
 */
export async function approveSenderForDemoAction(senderId: string): Promise<SenderResult> {
  if (!demoFeaturesEnabled()) {
    return { ok: false, message: enServerText.notInThisMode };
  }

  const auth = await authorize("sender.apply");
  if (!auth.ok) return { ok: false, message: auth.error.message };
  if (!isUuid(senderId)) return { ok: false, message: enServerText.senderNotAwaiting };

  const updated = await db
    .update(senderIdentities)
    .set({ status: "APPROVED", decidedAt: new Date(), decisionReason: "Approved in demo mode" })
    .where(
      and(
        eq(senderIdentities.id, senderId),
        // Scoped: a sender id from another tenant does not resolve.
        eq(senderIdentities.organizationId, auth.ctx.org.organizationId),
        eq(senderIdentities.status, "PENDING"),
      ),
    )
    .returning({ id: senderIdentities.id, value: senderIdentities.value });

  if (updated.length === 0) {
    return { ok: false, message: enServerText.senderNotAwaiting };
  }

  await recordAudit({
    action: "sender.demo_approved",
    organizationId: auth.ctx.org.organizationId,
    actorUserId: auth.ctx.user.id,
    objectType: "sender_identity",
    objectId: senderId,
    metadata: { sender: updated[0]!.value, demo: true },
  });

  revalidatePath("/app/settings/senders");
  return { ok: true, message: enServerText.senderApprovedDemo(updated[0]!.value) };
}
