"use server";

import { revalidatePath } from "next/cache";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/server/db";
import { campaigns, ledgerEntries, notifications, organizations, senderIdentities, wallets } from "@/server/db/schema";
import { ApprovalError, approveCampaign, rejectCampaign } from "@/server/domain/approval";
import { stopCampaign } from "@/server/jobs/dispatch";
import { dispatchAfterResponse } from "@/server/jobs/dispatch-after-response";
import { requirePlatformAdmin } from "@/server/auth/context";
import { recordAudit } from "@/server/audit";
import { missingSenderDocuments } from "@/server/domain/sender-document-rules";
import { listSenderDocuments } from "@/server/domain/sender-documents";
import { addSuppression } from "@/server/domain/suppression";
import { normalizePhone, splitPastedNumbers } from "@/server/domain/phone";
import { debitWallet, ensureWallet, postPurchase, WalletError } from "@/server/domain/wallet";
import { MOCK_DEFAULTS } from "@/server/config";
import { demoFeaturesEnabled } from "@/server/env";
import { isUuid } from "@/server/uuid";
import { updateInquiry } from "@/server/domain/inquiries";
import { enServerText } from "@/i18n/locales/en-server-text";
import { getLocale } from "@/i18n/server";

/**
 * Platform administration.
 *
 * Every decision here records who made it, when, and why. These run on the
 * separate admin surface and re-check platform-admin status on each call —
 * being on an admin page is not by itself authorization.
 */

export type AdminResult = { ok: boolean; message: string };

const DECISIONS = ["ACTIVE", "NEEDS_INFORMATION", "SUSPENDED", "REJECTED"] as const;

/** Approve, suspend, reject or request more information for a business. */
export async function decideVerificationAction(formData: FormData): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();

  const parsed = z
    .object({
      organizationId: z.string().uuid(),
      decision: z.enum(DECISIONS),
      reason: z.string().max(500).optional(),
    })
    .safeParse({
      organizationId: formData.get("organizationId"),
      decision: formData.get("decision"),
      reason: String(formData.get("reason") ?? ""),
    });

  if (!parsed.success) return { ok: false, message: enServerText.decisionNotValid };

  const { organizationId, decision, reason } = parsed.data;

  // A rejection or suspension without a reason is not reviewable later.
  if (decision !== "ACTIVE" && !reason?.trim()) {
    return { ok: false, message: enServerText.giveDecisionReason };
  }

  await db.transaction(async (tx) => {
    await tx
      .update(organizations)
      .set({
        status: decision,
        statusReason: reason?.trim() || null,
        statusChangedBy: admin.id,
        statusChangedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(organizations.id, organizationId));

    if (decision === "ACTIVE") {
      await ensureWallet(organizationId, tx);
      // Demo credit so an approved account can be tried out. Never in LIVE.
      if (demoFeaturesEnabled() && MOCK_DEFAULTS.demoFundingCentavos > 0) {
        await postPurchase(tx, {
          organizationId,
          amountCentavos: MOCK_DEFAULTS.demoFundingCentavos,
          operationRef: `demo-funding:${organizationId}`,
          actorUserId: admin.id,
          reason: "Demo funding on approval — not a real payment",
        }).catch(() => {
          // Already funded: the unique operation reference makes this a no-op.
        });
      }
    }

    // Stored in English, built from the server-text dictionary, so the
    // dashboard can show it in the reader's language (i18n/server-text.ts).
    await tx.insert(notifications).values({
      organizationId,
      kind: "VERIFICATION_DECISION",
      title:
        decision === "ACTIVE"
          ? enServerText.businessApproved
          : enServerText.accountStatusNow(decision.toLowerCase().replace("_", " ")),
      body: reason?.trim() || enServerText.noFurtherDetail,
      href: "/app/account-status",
    });

    await recordAudit(
      {
        action: "admin.verification_decision",
        organizationId,
        actorUserId: admin.id,
        actorKind: "PLATFORM_ADMIN",
        objectType: "organization",
        objectId: organizationId,
        metadata: { decision, reason: reason?.trim() ?? null },
      },
      tx,
    );
  });

  revalidatePath("/admin/verification");
  revalidatePath("/admin");
  return { ok: true, message: enServerText.decisionRecorded(decision.toLowerCase().replace("_", " ")) };
}

/** Approve, reject or revoke a sender identity. */
export async function decideSenderAction(formData: FormData): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();

  const parsed = z
    .object({
      senderId: z.string().uuid(),
      decision: z.enum(["APPROVED", "REJECTED", "REVOKED"]),
      reason: z.string().max(500).optional(),
      supportsInboundReplies: z.boolean().optional(),
    })
    .safeParse({
      senderId: formData.get("senderId"),
      decision: formData.get("decision"),
      reason: String(formData.get("reason") ?? ""),
      supportsInboundReplies: formData.get("supportsInboundReplies") === "on",
    });

  if (!parsed.success) return { ok: false, message: enServerText.decisionNotValid };

  const sender = (
    await db
      .select()
      .from(senderIdentities)
      .where(eq(senderIdentities.id, parsed.data.senderId))
      .limit(1)
  )[0];
  if (!sender) return { ok: false, message: enServerText.senderIdentityGone };

  await db.transaction(async (tx) => {
    await tx
      .update(senderIdentities)
      .set({
        status: parsed.data.decision,
        // Drives whether the app may ever tell recipients to reply STOP.
        supportsInboundReplies: parsed.data.supportsInboundReplies ?? false,
        decidedBy: admin.id,
        decidedAt: new Date(),
        decisionReason: parsed.data.reason?.trim() || null,
        updatedAt: new Date(),
      })
      .where(eq(senderIdentities.id, parsed.data.senderId));

    // Papers may reach the platform another way, so a missing one does not
    // block the decision; the record says what was attached when it was made.
    const papers = (await listSenderDocuments({ senderIds: [sender.id] }, tx)).get(sender.id) ?? [];

    await recordAudit(
      {
        action: "admin.sender_decision",
        organizationId: sender.organizationId,
        actorUserId: admin.id,
        actorKind: "PLATFORM_ADMIN",
        objectType: "sender_identity",
        objectId: sender.id,
        metadata: {
          decision: parsed.data.decision,
          sender: sender.value,
          documentsMissing: missingSenderDocuments(papers).join(", ") || "none",
        },
      },
      tx,
    );
  });

  revalidatePath("/admin/senders");
  return { ok: true, message: enServerText.senderDecided(parsed.data.decision) };
}

const INQUIRY_STATUSES = [
  "NEW",
  "CONTACTED",
  "REVIEWING",
  "QUOTATION_SENT",
  "CONTRACTED",
  "COMPLETED",
  "REJECTED",
] as const;

/**
 * Moves an inquiry along the pipeline.
 *
 * This is a CRM record and nothing more. Marking an inquiry CONTRACTED does not
 * queue a single SMS — a contracted campaign still goes through the normal
 * reviewed send path.
 */
export async function updateInquiryAction(formData: FormData): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();

  const parsed = z
    .object({
      inquiryId: z.string().uuid(),
      status: z.enum(INQUIRY_STATUSES),
      note: z.string().max(2000).optional(),
      // Empty means nobody; absent (an older form) means whoever saves it.
      ownerUserId: z.union([z.literal(""), z.string().uuid()]).optional(),
    })
    .safeParse({
      inquiryId: formData.get("inquiryId"),
      status: formData.get("status"),
      note: String(formData.get("note") ?? ""),
      ownerUserId: formData.get("ownerUserId") ?? undefined,
    });

  if (!parsed.success) return { ok: false, message: enServerText.updateNotValid };

  const outcome = await updateInquiry({
    inquiryId: parsed.data.inquiryId,
    status: parsed.data.status,
    note: parsed.data.note?.trim() || null,
    ownerUserId:
      parsed.data.ownerUserId === undefined ? admin.id : parsed.data.ownerUserId || null,
    actor: { id: admin.id, fullName: admin.fullName },
    actorLocale: await getLocale(),
  });
  if (!outcome.ok) return { ok: false, message: enServerText.updateNotValid };

  revalidatePath("/admin/inquiries");
  revalidatePath("/admin");
  return {
    ok: true,
    message: outcome.statusChanged
      ? enServerText.inquiryMovedEmailed(parsed.data.status.replace("_", " "))
      : enServerText.inquiryUpdated,
  };
}

/** Adds a platform-wide safety block. Admin only, by design. */
export async function addPlatformSuppressionAction(formData: FormData): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();

  const raw = String(formData.get("numbers") ?? "");
  const reason = String(formData.get("reason") ?? "").trim();
  if (!reason) return { ok: false, message: enServerText.giveBlockReason };

  const entries = splitPastedNumbers(raw);
  if (entries.length === 0) return { ok: false, message: enServerText.enterNumber };

  let added = 0;
  let invalid = 0;

  await db.transaction(async (tx) => {
    for (const entry of entries) {
      const result = normalizePhone(entry);
      if (!result.ok) {
        invalid += 1;
        continue;
      }
      const created = await addSuppression(tx, {
        normalized: result.normalized,
        scope: "PLATFORM",
        organizationId: null,
        reason,
        source: "ADMIN",
        createdBy: admin.id,
      });
      if (created.created) added += 1;
    }

    await recordAudit(
      {
        action: "admin.platform_suppression_added",
        actorUserId: admin.id,
        actorKind: "PLATFORM_ADMIN",
        objectType: "suppression",
        metadata: { added, invalid, reason },
      },
      tx,
    );
  });

  revalidatePath("/admin/suppression");
  return {
    ok: true,
    message:
      invalid > 0
        ? enServerText.platformBlockedSomeInvalid(String(added), String(invalid))
        : enServerText.platformBlocked(String(added)),
  };
}

/** Adjusts an organization's sending limits. */
export async function updateLimitsAction(formData: FormData): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();

  const parsed = z
    .object({
      organizationId: z.string().uuid(),
      dailyCredit: z.coerce.number().int().nonnegative().nullable().optional(),
      monthlyCredit: z.coerce.number().int().nonnegative().nullable().optional(),
      daily: z.coerce.number().int().positive().max(1_000_000),
      monthly: z.coerce.number().int().positive().max(10_000_000),
    })
    .safeParse({
      organizationId: formData.get("organizationId"),
      dailyCredit: formData.has("dailyCredit") ? formData.get("dailyCredit") || null : undefined,
      monthlyCredit: formData.has("monthlyCredit") ? formData.get("monthlyCredit") || null : undefined,
      daily: formData.get("daily"),
      monthly: formData.get("monthly"),
    });

  if (!parsed.success) return { ok: false, message: enServerText.limitsNotValid };
  if (parsed.data.daily > parsed.data.monthly) {
    return { ok: false, message: enServerText.dailyOverMonthly };
  }

  await db.transaction(async (tx) => {
    await tx
      .update(organizations)
      .set({
        dailyCreditLimit: parsed.data.dailyCredit,
        monthlyCreditLimit: parsed.data.monthlyCredit,
        dailyDestinationLimit: parsed.data.daily,
        monthlyDestinationLimit: parsed.data.monthly,
        updatedAt: new Date(),
      })
      .where(eq(organizations.id, parsed.data.organizationId));

    await recordAudit(
      {
        action: "admin.limits_updated",
        organizationId: parsed.data.organizationId,
        actorUserId: admin.id,
        actorKind: "PLATFORM_ADMIN",
        objectType: "organization",
        objectId: parsed.data.organizationId,
        metadata: { ...parsed.data },
      },
      tx,
    );
  });

  revalidatePath("/admin/customers");
  return { ok: true, message: enServerText.limitsUpdated };
}

/** Operator decisions always use the separately authenticated platform-admin surface. */
export async function operateCampaignAction(id: string, operation: "approve" | "reject" | "stop" | "note", reason: string): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();
  const note = z.string().trim().min(1).max(300).safeParse(reason);
  if (!isUuid(id) || !note.success || !["approve", "reject", "stop", "note"].includes(operation))
    return { ok: false, message: enServerText.decisionNotValid };
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, id));
  if (!campaign) return { ok: false, message: enServerText.campaignNotFound };
  const args = { organizationId: campaign.organizationId, campaignId: id, approverUserId: admin.id, platformAdmin: true };
  try {
    if (operation === "approve") {
      await approveCampaign({ ...args, allowSelfApproval: false, note: note.data });
      dispatchAfterResponse();
    }
    if (operation === "reject") await rejectCampaign({ ...args, reason: note.data });
    if (operation === "stop") await stopCampaign(id, campaign.organizationId, { id: admin.id, kind: "PLATFORM_ADMIN", note: note.data });
  } catch (e) {
    if (e instanceof ApprovalError) return { ok: false, message: e.message };
    throw e;
  }
  if (operation === "note") await recordAudit({ action: "admin.campaign_note", actorKind: "PLATFORM_ADMIN", actorUserId: admin.id,
    organizationId: campaign.organizationId, objectType: "campaign", objectId: id, metadata: { operation, note: note.data } });
  revalidatePath("/admin/activity");
  return { ok: true, message: enServerText.saved };
}

/** Every operator credit entry has a stable request key and a recorded reason. */
export async function recordCreditAction(form: FormData): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();
  const result = z.object({
    organizationId: z.uuid(), key: z.uuid(), type: z.enum(["ADJUSTMENT", "PROMOTION", "EXPIRY"]),
    amount: z.coerce.number().int().min(-2147483647).max(2147483647).refine(value => value !== 0),
    reason: z.string().trim().min(1).max(300),
  }).safeParse(Object.fromEntries(form));
  if (!result.success) return { ok: false, message: enServerText.requestNotValid };
  const { organizationId, key, type, amount, reason } = result.data;
  if ((type === "PROMOTION" && amount < 0) || (type === "EXPIRY" && amount > 0))
    return { ok: false, message: enServerText.requestNotValid };
  const operationRef = `operator:${admin.id}:${key}`;
  try {
    return await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${operationRef}, 0))`);
      const [prior] = await tx.select().from(ledgerEntries).where(eq(ledgerEntries.operationRef, operationRef));
      if (prior) {
        const same = prior.organizationId === organizationId && prior.amountCentavos === amount && prior.type === type && prior.reason === reason;
        return { ok: same, message: same ? enServerText.saved : enServerText.requestKeyReused };
      }
      const [org] = await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId));
      if (!org) return { ok: false, message: enServerText.accountNotFound };
      const entry = { organizationId, amountCentavos: Math.abs(amount), actorUserId: admin.id, operationRef, reason };
      if (amount > 0) await postPurchase(tx, { ...entry, type: type === "PROMOTION" ? type : "ADJUSTMENT" });
      else await debitWallet(tx, { ...entry, type: type === "EXPIRY" ? type : "ADJUSTMENT" });
      await recordAudit({ actorUserId: admin.id, actorKind: "PLATFORM_ADMIN", action: "admin.credit_entry",
        organizationId, objectType: "wallet", objectId: organizationId, metadata: { amount, type, reason, operationRef } }, tx);
      return { ok: true, message: enServerText.saved };
    });
  } catch (error) {
    if (error instanceof WalletError) return { ok: false, message: enServerText.adjustmentRefused };
    throw error;
  }
}

/** Lifts a sending freeze once an operator has settled the debt. */
export async function clearSendingFreezeAction(organizationId: string): Promise<AdminResult> {
  const admin = await requirePlatformAdmin();
  if (!isUuid(organizationId)) return { ok: false, message: enServerText.accountNotFound };

  await db.transaction(async (tx) => {
    await tx
      .update(wallets)
      .set({ sendingFrozen: false, updatedAt: new Date() })
      .where(eq(wallets.organizationId, organizationId));

    await recordAudit(
      {
        action: "admin.sending_freeze_cleared",
        organizationId,
        actorUserId: admin.id,
        actorKind: "PLATFORM_ADMIN",
        objectType: "wallet",
        objectId: organizationId,
      },
      tx,
    );
  });

  revalidatePath("/admin/credits");
  return { ok: true, message: enServerText.freezeLifted };
}
