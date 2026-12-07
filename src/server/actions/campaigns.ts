"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { authorize, referenceId } from "@/server/auth/context";
import {
  issueQuote,
  priceCampaign,
  QuoteError,
  samplesForReview,
  type PricedMessage,
} from "@/server/domain/quote";
import { submitCampaign, SubmitError } from "@/server/domain/submit";
import { stopCampaign } from "@/server/jobs/dispatch";
import { dispatchAfterResponse } from "@/server/jobs/dispatch-after-response";
import { getWallet } from "@/server/domain/wallet";
import { maskNormalized } from "@/server/domain/phone";
import { formatCentavos } from "@/server/config";
import { getEffectiveConfig } from "@/server/domain/app-config";
import { recordAudit } from "@/server/audit";
import { checkRateLimit } from "@/server/security/rate-limit";
import { draftSchema, saveDraft } from "@/server/domain/drafts";
import { isUuid } from "@/server/uuid";
import { enServerText } from "@/i18n/locales/en-server-text";

/**
 * Send-path server actions.
 *
 * These are the authority. The wizard's live counters are a preview; what the
 * customer is actually offered and charged is decided here, on the server,
 * against the database.
 */

const draftRef = z.object({ id: z.uuid(), version: z.number().int().nonnegative() });
export async function saveDraftAction(raw: unknown) {
  const auth = await authorize("campaign.create");
  if (!auth.ok) return { ok: false as const, message: auth.error.message };
  const parsed = z.object({ ref: draftRef, name: z.string().trim().min(1).max(120), values: draftSchema }).safeParse(raw);
  if (!parsed.success) return { ok: false as const, message: enServerText.requestNotValid };
  const { ref, name, values } = parsed.data;
  const version = await saveDraft(auth.ctx.org.organizationId, auth.ctx.user.id, ref, name, values);
  return version ? { ok: true as const, id: ref.id, version } : { ok: false as const, message: enServerText.draftChanged };
}

export type QuoteView = {
  quoteId: string;
  recipientCount: number;
  segmentsPerMessage: number;
  segmentTotal: number;
  encoding: "GSM7" | "UCS2";
  unitPriceLabel: string;
  totalLabel: string;
  totalCentavos: number;
  availableLabel: string;
  sufficientFunds: boolean;
  exclusions: { invalid: number; duplicate: number; suppressed: number };
  reviewedAt: string;
  expiresAt: string;
  scheduledAt: string | null;
  sampleMasked: string[];
  senderValue: string;
  /** Whether "Reply STOP" may be shown: only if this sender can receive replies. */
  senderAcceptsReplies: boolean;
  /** Content checks will hold the campaign for an approver once confirmed. */
  requiresApproval: boolean;
  approvalReason: string | null;
  personalized: boolean;
  /** The first few rendered messages, and the longest one (MSG-03), marked. */
  sampleMessages: Array<{
    numberMasked: string;
    body: string;
    segments: number;
    encoding: "GSM7" | "UCS2";
    longest: boolean;
  }>;
};

/** The review's samples, with numbers masked: the browser never gets them whole. */
function reviewSamples(messages: PricedMessage[]): QuoteView["sampleMessages"] {
  return samplesForReview(messages).map((message) => ({
    numberMasked: maskNormalized(message.number),
    body: message.body,
    segments: message.segments,
    encoding: message.encoding,
    longest: message.longest,
  }));
}

function sendFailure(code: string, error: string, supportRef = referenceId()) {
  console.warn("[campaign]", { supportRef, code });
  return { ok: false as const, error, code, supportRef };
}

export type QuoteResult =
  | { ok: true; quote: QuoteView }
  | { ok: false; error: string; code: string; supportRef: string };

const quoteInput = z.object({
  senderIdentityId: z.string().uuid(enServerText.chooseSender),
  body: z.string().min(1, enServerText.enterMessage),
  recipients: z.array(z.string()),
  importId: z.string().uuid().optional(),
  scheduledAt: z.string().optional().nullable(),
  purpose: z.enum(["INFORMATIONAL", "PROMOTIONAL"]).default("INFORMATIONAL"),
});

/** Composer preview uses the quoting rules without storing a quote or reserving credit. */
export async function previewCostAction(raw: unknown) {
  const auth = await authorize("campaign.send");
  if (!auth.ok) return null;
  const input = quoteInput.safeParse(raw);
  if (!input.success || !(await checkRateLimit("preview", auth.ctx.org.organizationId)).allowed) return null;
  try {
    const price = await priceCampaign({ organizationId: auth.ctx.org.organizationId, userId: auth.ctx.user.id,
      senderIdentityId: input.data.senderIdentityId, purpose: input.data.purpose, body: input.data.body,
      rawRecipients: input.data.recipients, importId: input.data.importId, config: await getEffectiveConfig() });
    return { recipients: price.recipientCount, segments: price.segmentTotal, cost: price.maxAuthorizedCostCentavos,
      encoding: price.encoding, suppressed: price.exclusions.suppressed };
  } catch (error) {
    if (error instanceof QuoteError) return null;
    throw error;
  }
}

export async function createQuoteAction(raw: unknown): Promise<QuoteResult> {
  const auth = await authorize("campaign.send");
  if (!auth.ok) {
    return sendFailure(auth.error.code, auth.error.message, auth.error.supportRef);
  }

  const quoteLimit = await checkRateLimit("quote", auth.ctx.org.organizationId);
  if (!quoteLimit.allowed) {
    return sendFailure("RATE_LIMITED", quoteLimit.message);
  }

  const parsed = quoteInput.safeParse(raw);
  if (!parsed.success) {
    return sendFailure("INVALID_INPUT", parsed.error.issues[0]?.message ?? enServerText.requestNotValid);
  }

  try {
    const quote = await issueQuote({
      organizationId: auth.ctx.org.organizationId,
      userId: auth.ctx.user.id,
      senderIdentityId: parsed.data.senderIdentityId,
      purpose: parsed.data.purpose,
      body: parsed.data.body,
      rawRecipients: parsed.data.recipients,
      importId: parsed.data.importId,
      scheduledAt: parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : null,
      config: await getEffectiveConfig(),
    });

    const wallet = await getWallet(auth.ctx.org.organizationId);

    // Look up the sender once more purely to decide opt-out wording.
    const { db } = await import("@/server/db");
    const { senderIdentities } = await import("@/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const sender = (
      await db
        .select()
        .from(senderIdentities)
        .where(eq(senderIdentities.id, parsed.data.senderIdentityId))
        .limit(1)
    )[0];

    return {
      ok: true,
      quote: {
        quoteId: quote.id,
        recipientCount: quote.recipientCount,
        segmentsPerMessage: quote.segmentsPerMessage,
        segmentTotal: quote.segmentTotal,
        encoding: quote.encoding,
        unitPriceLabel: formatCentavos(quote.unitPriceCentavos),
        totalLabel: formatCentavos(quote.maxAuthorizedCostCentavos),
        totalCentavos: quote.maxAuthorizedCostCentavos,
        availableLabel: formatCentavos(wallet.availableCentavos),
        sufficientFunds: wallet.availableCentavos >= quote.maxAuthorizedCostCentavos,
        exclusions: {
          invalid: quote.exclusions.invalid,
          duplicate: quote.exclusions.duplicate,
          suppressed: quote.exclusions.suppressed,
        },
        reviewedAt: new Date().toISOString(),
        expiresAt: quote.expiresAt.toISOString(),
        scheduledAt: quote.scheduledAt?.toISOString() ?? null,
        // Only ever masked numbers leave the server for the review screen.
        sampleMasked: quote.recipients.slice(0, 5).map(maskNormalized),
        senderValue: sender?.value ?? "",
        senderAcceptsReplies: sender?.supportsInboundReplies ?? false,
        requiresApproval: quote.requiresApproval,
        approvalReason: quote.approvalReason,
        personalized: quote.personalized,
        sampleMessages: reviewSamples(quote.messages),
      },
    };
  } catch (err) {
    if (err instanceof QuoteError) return sendFailure(err.code, err.message);
    throw err;
  }
}

export type ConfirmResult =
  | { ok: true; campaignId: string; includedCount: number; scheduled: boolean }
  | { ok: false; error: string; code: string; supportRef: string };

const confirmInput = z.object({
  quoteId: z.string().uuid(),
  name: z.string().min(1).max(120),
  idempotencyKey: z.string().min(8).max(200),
  authorized: z.literal(true),
  draft: draftRef.optional(),
});

/**
 * Final confirmation. Bound to the exact quote; the idempotency key comes from
 * the review screen, so a double-click or a retry lands on the same campaign.
 */
export async function confirmSendAction(raw: unknown): Promise<ConfirmResult> {
  const auth = await authorize("campaign.send");
  if (!auth.ok) return sendFailure(auth.error.code, auth.error.message, auth.error.supportRef);

  const dispatchLimit = await checkRateLimit("dispatch", auth.ctx.org.organizationId);
  if (!dispatchLimit.allowed) {
    return sendFailure("RATE_LIMITED", dispatchLimit.message);
  }

  const parsed = confirmInput.safeParse(raw);
  if (!parsed.success) {
    return sendFailure("INVALID_INPUT", enServerText.confirmationNotValid);
  }

  try {
    const result = await submitCampaign({
      quoteId: parsed.data.quoteId,
      organizationId: auth.ctx.org.organizationId,
      userId: auth.ctx.user.id,
      name: parsed.data.name,
      declaredAuthorized: parsed.data.authorized,
      draft: parsed.data.draft,
      idempotencyKey: parsed.data.idempotencyKey,
      config: await getEffectiveConfig(),
    });

    revalidatePath("/app/campaigns");
    revalidatePath("/app/dashboard");
    dispatchAfterResponse();

    return {
      ok: true,
      campaignId: result.campaignId,
      includedCount: result.includedCount,
      scheduled: result.scheduledAt !== null,
    };
  } catch (err) {
    if (err instanceof SubmitError) return sendFailure(err.code, err.message);
    throw err;
  }
}

export type StopResult =
  | { ok: true; prevented: number; alreadyAccepted: number; unresolved: number }
  | { ok: false; error: string };

/** Stops a campaign and reports honestly what could and could not be stopped. */
export async function stopCampaignAction(campaignId: string): Promise<StopResult> {
  const auth = await authorize("campaign.cancel");
  if (!auth.ok) return { ok: false, error: auth.error.message };
  if (!isUuid(campaignId)) return { ok: false, error: enServerText.campaignNotFound };

  const result = await stopCampaign(campaignId, auth.ctx.org.organizationId, { id: auth.ctx.user.id, kind: "USER" });

  await recordAudit({
    action: "campaign.stop_requested",
    organizationId: auth.ctx.org.organizationId,
    actorUserId: auth.ctx.user.id,
    objectType: "campaign",
    objectId: campaignId,
    metadata: result,
  });

  revalidatePath(`/app/campaigns/${campaignId}`);
  return { ok: true, ...result };
}
