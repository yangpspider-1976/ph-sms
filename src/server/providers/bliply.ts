import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/server/env";
import type {
  DeliveryEvent,
  ErrorCategory,
  ProviderCapabilities,
  SmsProvider,
  SubmissionOutcome,
} from "./sms";

/**
 * Bliply, through the SMPP relay (`relay/`, docs/SMPP-RELAY.md).
 *
 * Bliply speaks SMPP only, to one whitelisted address, so the platform never
 * connects to it directly. It hands each message to the relay over HTTPS and
 * receives delivery receipts back from it, signed, at /api/webhooks/sms.
 *
 * Configured with the generic partner variables, so the go-live checks apply
 * unchanged:
 *   SMS_PROVIDER=bliply
 *   PARTNER_SMS_BASE_URL        the relay's https:// address
 *   PARTNER_SMS_API_KEY         the relay's RELAY_API_TOKEN
 *   PARTNER_SMS_WEBHOOK_SECRET  the relay's RELAY_SIGNING_SECRET
 *
 * What is known comes from Bliply's written answers of 14 December 2026
 * (summarised in docs/SMPP-RELAY.md). What is not yet known is marked below.
 */

/** Signed receipts older than this are refused, so a captured one cannot be replayed later. */
const MAX_CLOCK_SKEW_SECONDS = 300;

type RelayAnswer =
  | { outcome: "ACCEPTED"; reference: string }
  | { outcome: "REJECTED"; commandStatus: number | null; code: string; message: string; retryable?: boolean }
  | { outcome: "UNKNOWN"; code: string; message: string }
  | { outcome: "NOT_FOUND" };

/**
 * Bliply's submit_sm_resp codes (their answer 19) onto the platform's
 * categories. A code not listed is PERMANENT: never retried blindly.
 */
const SUBMIT_CATEGORY: Record<number, ErrorCategory> = {
  0x01: "PERMANENT", // ESME_RINVMSGLEN: fix the message first
  0x04: "TRANSIENT", // ESME_RINVBNDSTS: the relay rebinds; nothing was taken
  0x0a: "SENDER", // ESME_RINVSRCADR: sender name not registered
  0x0b: "RECIPIENT", // ESME_RINVDSTADR
  0x0d: "AUTH", // ESME_RBINDFAIL
  0x0e: "AUTH", // ESME_RINVPASWD
  0x0f: "AUTH", // ESME_RINVSYSID
  0x15: "AUTH", // account inactive or sending disabled: contact Bliply
  0x58: "TRANSIENT", // ESME_RTHROTTLED: the relay already backed off 4 times
};

/**
 * Receipt error codes (their answer 19, "Delivery Receipt Error Codes") for a
 * REJECTD message. 007 is our own prepaid balance with Bliply.
 */
const RECEIPT_CATEGORY: Record<string, ErrorCategory> = {
  "001": "RECIPIENT", // unknown network or invalid number
  "007": "BALANCE",
  "013": "RECIPIENT", // blacklisted number
  "031": "POLICY", // restricted keyword
  "065": "POLICY", // multipart policy
};

export class BliplySmsProvider implements SmsProvider {
  readonly capabilities: ProviderCapabilities = {
    name: "bliply",
    // Open question 6: whether ₱, curly quotes and Korean go through as
    // Unicode. On until Bliply says otherwise; BLIPLY_SUPPORTS_UNICODE=false
    // limits the composer to GSM characters.
    supportsUnicode: env.BLIPLY_SUPPORTS_UNICODE,
    supportsNonBmp: false,
    // "Emoji are not supported."
    supportsEmoji: false,
    // "Marketing campaigns are limited to 7am – 9pm."
    limitsPromotionalHours: true,
    // The relay records every key it submitted and its outcome.
    supportsQuery: true,
    supportsDeliveryWebhook: true,
    // The relay will not send a key twice, but a relay crash between sending
    // and recording would lose that memory, so it is not a guarantee.
    guaranteesIdempotency: false,
    idempotencyWindowMs: 0,
    // Open question 6: Bliply's maximum number of parts.
    maxSegments: 6,
    gsm7Single: 160,
    gsm7Concatenated: 153,
    ucs2Single: 70,
    ucs2Concatenated: 67,
  };

  async submitMessage(input: {
    stableKey: string;
    normalizedNumber: string;
    sender: string;
    content: string;
  }): Promise<SubmissionOutcome> {
    const started = Date.now();
    let answer: RelayAnswer;
    try {
      const res = await fetch(new URL("/messages", env.PARTNER_SMS_BASE_URL), {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.PARTNER_SMS_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          key: input.stableKey,
          to: input.normalizedNumber,
          from: input.sender,
          text: input.content,
        }),
        signal: AbortSignal.timeout(env.PARTNER_SMS_TIMEOUT_MS),
      });
      if (res.status === 401) {
        // Refused before anything was sent: our token is wrong.
        return rejected("AUTH", "RELAY_UNAUTHORIZED", "The relay refused our token.", started);
      }
      if (res.status === 400) {
        return rejected("RECIPIENT", "RELAY_BAD_REQUEST", "The relay refused the number or message.", started);
      }
      if (!res.ok) {
        // A proxy error may have come after the relay sent the message.
        return { outcome: "UNKNOWN", code: `RELAY_HTTP_${res.status}`, message: "The relay did not answer normally.", latencyMs: Date.now() - started };
      }
      answer = (await res.json()) as RelayAnswer;
    } catch (err) {
      // A timeout or a dropped connection: the relay may have sent it.
      return {
        outcome: "UNKNOWN",
        code: "RELAY_NO_ANSWER",
        message: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - started,
      };
    }
    return mapAnswer(answer, started);
  }

  async querySubmission(stableKey: string): Promise<SubmissionOutcome | null> {
    const started = Date.now();
    try {
      const res = await fetch(new URL(`/messages/${encodeURIComponent(stableKey)}`, env.PARTNER_SMS_BASE_URL), {
        headers: { authorization: `Bearer ${env.PARTNER_SMS_API_KEY}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const answer = (await res.json()) as RelayAnswer;
      // Only a confirmed acceptance settles an UNKNOWN. Anything else leaves it
      // for an operator: the relay may simply not know.
      return answer.outcome === "ACCEPTED" ? mapAnswer(answer, started) : null;
    } catch {
      return null;
    }
  }

  verifyAndMapDeliveryEvent(rawBody: string, headers: Record<string, string>): DeliveryEvent | null {
    const secret = env.PARTNER_SMS_WEBHOOK_SECRET;
    const timestamp = headers["x-relay-timestamp"] ?? "";
    const given = headers["x-relay-signature"] ?? "";
    if (!secret || !/^\d{9,11}$/.test(timestamp)) return null;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) return null;

    const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    try {
      return this.mapDeliveryEvent(JSON.parse(rawBody) as Record<string, unknown>);
    } catch {
      return null;
    }
  }

  mapDeliveryEvent(payload: Record<string, unknown>): DeliveryEvent | null {
    const { eventId, reference, stat, err } = payload;
    if (typeof eventId !== "string" || typeof reference !== "string" || typeof stat !== "string") return null;
    return mapReceipt(eventId, reference, stat, typeof err === "string" ? err : "000");
  }
}

/** Bliply's receipt states onto the platform's delivery states. */
export function mapReceipt(eventId: string, reference: string, stat: string, err: string): DeliveryEvent {
  const code = `${stat}:${err}`;
  const base = { externalEventId: eventId, reference, code, occurredAt: new Date() };
  switch (stat) {
    case "DELIVRD":
      return { ...base, status: "DELIVERED" };
    case "EXPIRED":
      return { ...base, status: "EXPIRED" };
    case "REJECTD":
      // Refused by Bliply after acceptance: it never reached a network.
      return { ...base, status: "UNDELIVERED", refusedByProvider: true, category: RECEIPT_CATEGORY[err] ?? "PERMANENT" };
    case "UNDELIV":
    case "DELETED":
      return { ...base, status: "UNDELIVERED" };
    default:
      // ACCEPTD, UNKNOWN or anything new: not a final answer.
      return { ...base, status: "PENDING" };
  }
}

function mapAnswer(answer: RelayAnswer, started: number): SubmissionOutcome {
  const latencyMs = Date.now() - started;
  switch (answer.outcome) {
    case "ACCEPTED":
      return { outcome: "ACCEPTED", reference: answer.reference, latencyMs };
    case "REJECTED": {
      // Not sent at all (the relay was not bound): safe to retry later.
      if (answer.commandStatus === null) {
        return rejected(answer.retryable ? "TRANSIENT" : "PERMANENT", answer.code, answer.message, started);
      }
      return rejected(SUBMIT_CATEGORY[answer.commandStatus] ?? "PERMANENT", answer.code, answer.message, started);
    }
    case "UNKNOWN":
      return { outcome: "UNKNOWN", code: answer.code, message: answer.message, latencyMs };
    default:
      return { outcome: "UNKNOWN", code: "RELAY_UNEXPECTED", message: "The relay gave an answer we do not understand.", latencyMs };
  }
}

function rejected(category: ErrorCategory, code: string, message: string, started: number): SubmissionOutcome {
  return { outcome: "REJECTED", category, code, message, latencyMs: Date.now() - started };
}
