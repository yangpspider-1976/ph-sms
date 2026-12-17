import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { STATUS, isReceipt, parseReceipt, splitMessage } from "./smpp.ts";
import type { GsmCharset, SmFields } from "./smpp.ts";
import { NotSentError, SmppSession } from "./session.ts";
import { RelayStore } from "./store.ts";

/**
 * The PH SMS ⇄ Bliply relay.
 *
 * Bliply only accepts SMPP from whitelisted addresses, and holds receipts only
 * for a bound session, so one always-on process on a fixed-IP server holds the
 * connection. The platform (on Vercel or anywhere) talks to it over HTTPS:
 *
 *   POST /messages        submit one message    (bearer token)
 *   GET  /messages/:key   what happened to it   (bearer token)
 *   GET  /health          bound or not
 *
 * Receipts go the other way, signed, to the platform's /api/webhooks/sms, and
 * are kept on disk until the platform answers 2xx.
 */

export type RelayConfig = {
  smpp: {
    host: string;
    port: number;
    systemId: string;
    password: string;
    systemType?: string;
    enquireLinkMs: number;
    responseTimeoutMs: number;
    window: number;
    /** Submissions per second from this relay. Bliply's 50 is per account. */
    tps: number;
    /** When set, every message uses it. Otherwise the platform's sender name is passed on. */
    sourceAddr?: string;
    sourceTon: number;
    sourceNpi: number;
    destTon: number;
    destNpi: number;
    charset: GsmCharset;
  };
  apiToken: string;
  /** Where receipts go: the platform's /api/webhooks/sms. */
  deliveryUrl: string;
  signingSecret: string;
  dataPath: string;
  listenHost: string;
  listenPort: number;
  log?: (line: string) => void;
};

export type SubmitResult =
  | { outcome: "ACCEPTED"; reference: string; parts: number }
  | { outcome: "REJECTED"; commandStatus: number | null; code: string; message: string; retryable: boolean }
  | { outcome: "UNKNOWN"; code: string; message: string };

const MAX_BODY = 64 * 1024;
/** Bliply's advice for throttling: back off 1, 2, 4 and 8 seconds, with jitter. */
const THROTTLE_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000];

export class Relay {
  readonly config: RelayConfig;
  readonly session: SmppSession;
  readonly store: RelayStore;
  private server: http.Server | null = null;
  private outboxTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private forwarding: Promise<void> | null = null;
  private forwardAgain = false;
  private closed = false;
  private nextSlotAt = 0;
  private concatRef = randomInt(256);

  constructor(config: RelayConfig) {
    this.config = config;
    this.store = new RelayStore(config.dataPath);
    this.session = new SmppSession({ ...config.smpp, log: config.log });
    this.session.onDeliver((sm) => this.onDeliver(sm));
  }

  async start(): Promise<{ port: number }> {
    this.session.start();
    this.outboxTimer = setInterval(() => void this.forwardDue(), 1_000);
    this.pruneTimer = setInterval(() => this.prune(), 60 * 60 * 1000);
    this.server = http.createServer((req, res) => void this.route(req, res));
    await new Promise<void>((resolve) => this.server!.listen(this.config.listenPort, this.config.listenHost, resolve));
    const address = this.server.address();
    return { port: typeof address === "object" && address ? address.port : this.config.listenPort };
  }

  async stop(): Promise<void> {
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    // Unbind first so no new receipt arrives, let a forwarding run finish,
    // and only then close the database.
    await this.session.stop();
    await this.forwarding;
    this.closed = true;
    this.store.close();
  }

  /* --- Submitting ---------------------------------------------------------- */

  async submit(input: { key: string; to: string; from: string; text: string }): Promise<SubmitResult> {
    const prior = this.store.getSubmission(input.key);
    if (prior?.state === "ACCEPTED" && prior.reference) {
      // The platform asked twice (its first request timed out): same answer,
      // no second SMS.
      return { outcome: "ACCEPTED", reference: prior.reference, parts: 0 };
    }
    if (prior && prior.state !== "REJECTED") {
      return { outcome: "UNKNOWN", code: "KEY_UNRESOLVED", message: "This key was submitted before and its outcome is unknown." };
    }
    if (!this.session.bound) {
      return notSent("NOT_BOUND", "The relay is not connected to Bliply right now.");
    }

    this.concatRef = (this.concatRef + 1) & 0xff;
    let parts;
    try {
      parts = splitMessage(input.text, this.config.smpp.charset, this.concatRef);
    } catch (err) {
      return { outcome: "REJECTED", commandStatus: null, code: "TOO_LONG", message: (err as Error).message, retryable: false };
    }

    const smpp = this.config.smpp;
    const destination = input.to.replace(/^\+/, "");
    this.store.setSubmission(input.key, "IN_FLIGHT");
    const ids: string[] = [];

    for (const [index, part] of parts.entries()) {
      let attempt = 0;
      for (;;) {
        await this.pace();
        let resp;
        try {
          resp = await this.session.submit({
            sourceAddr: smpp.sourceAddr || input.from,
            sourceTon: smpp.sourceTon,
            sourceNpi: smpp.sourceNpi,
            destinationAddr: destination,
            destTon: smpp.destTon,
            destNpi: smpp.destNpi,
            esmClass: part.esmClass,
            registeredDelivery: 1,
            dataCoding: part.dataCoding,
            shortMessage: part.shortMessage,
          });
        } catch (err) {
          if (err instanceof NotSentError && index === 0) {
            this.store.setSubmission(input.key, "REJECTED", null, "not sent");
            return notSent("NOT_BOUND", err.message);
          }
          // It may have reached Bliply. Never re-sent from here.
          this.store.setSubmission(input.key, "UNKNOWN", ids[0] ?? null, (err as Error).message);
          return { outcome: "UNKNOWN", code: "NO_RESPONSE", message: `${(err as Error).message} (part ${index + 1} of ${parts.length})` };
        }

        if (resp.status === STATUS.ESME_ROK) {
          ids.push(resp.messageId);
          // Recorded before anything else runs, so a receipt that came in the
          // same packet finds its message.
          const done = this.store.recordPart(resp.messageId, ids[0]!, index + 1, parts.length);
          if (done) this.queueEvent(ids[0]!, done);
          break;
        }
        // Throttling means "not taken": the same part may be offered again.
        if (resp.status === STATUS.ESME_RTHROTTLED && attempt < THROTTLE_BACKOFF_MS.length) {
          await sleep(THROTTLE_BACKOFF_MS[attempt]! + randomInt(250));
          attempt += 1;
          continue;
        }
        const code = statusCode(resp.status);
        // Bliply: a system error must be reconciled before any retry. And once
        // a part has gone out, the message is half-sent: neither is a refusal.
        if (index > 0 || resp.status === STATUS.ESME_RSYSERR) {
          this.store.setSubmission(input.key, "UNKNOWN", ids[0] ?? null, code);
          return { outcome: "UNKNOWN", code, message: `Bliply answered ${code} for part ${index + 1} of ${parts.length}.` };
        }
        this.store.setSubmission(input.key, "REJECTED", null, code);
        return {
          outcome: "REJECTED",
          commandStatus: resp.status,
          code,
          message: `Bliply refused the message (${code}).`,
          retryable: resp.status === STATUS.ESME_RTHROTTLED || resp.status === STATUS.ESME_RINVBNDSTS,
        };
      }
    }

    const reference = ids[0]!;
    this.store.setSubmission(input.key, "ACCEPTED", reference);
    return { outcome: "ACCEPTED", reference, parts: ids.length };
  }

  /** Spaces submissions to the configured rate. */
  private async pace(): Promise<void> {
    const gap = 1000 / this.config.smpp.tps;
    const now = Date.now();
    const at = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = at + gap;
    if (at > now) await sleep(at - now);
  }

  /* --- Receipts ------------------------------------------------------------ */

  private async onDeliver(sm: SmFields): Promise<number> {
    if (this.closed) return STATUS.ESME_RSYSERR; // not stored: Bliply resends it
    if (!isReceipt(sm.esmClass)) {
      // An incoming SMS (a reply). Nothing on the platform reads replies yet.
      this.config.log?.("[relay] incoming message ignored (replies are not handled)");
      return STATUS.ESME_ROK;
    }
    const receipt = parseReceipt(sm);
    if (!receipt) {
      this.config.log?.("[relay] unreadable receipt acknowledged and ignored");
      return STATUS.ESME_ROK;
    }
    // Unmatched receipts are kept aside: either the acceptance is still being
    // recorded, or (on a shared account) the message is another system's.
    // Acknowledged either way, so Bliply stops resending it.
    const applied = this.store.applyReceipt(receipt.messageId, receipt);
    if (applied !== "unmatched" && applied.result) this.queueEvent(applied.reference, applied.result);
    return STATUS.ESME_ROK;
  }

  private queueEvent(reference: string, result: { stat: string; err: string; doneDate: string }): void {
    const event = {
      eventId: `${reference}:${result.stat}`,
      reference,
      stat: result.stat,
      err: result.err,
      doneDate: result.doneDate,
    };
    this.store.enqueue(event.eventId, JSON.stringify(event));
    void this.forwardDue();
  }

  /** Sends queued receipts to the platform. One run at a time. */
  forwardDue(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.forwarding) {
      // A receipt queued mid-run goes out right after it, not on the next tick.
      this.forwardAgain = true;
      return this.forwarding;
    }
    this.forwarding = (async () => {
      do {
        this.forwardAgain = false;
        await this.forwardBatch();
      } while (this.forwardAgain && !this.closed);
    })().finally(() => {
      this.forwarding = null;
    });
    return this.forwarding;
  }

  private async forwardBatch(): Promise<void> {
    for (const event of this.store.dueEvents()) {
      try {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const res = await fetch(this.config.deliveryUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-relay-timestamp": timestamp,
            "x-relay-signature": signature(this.config.signingSecret, timestamp, event.body),
          },
          body: event.body,
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) this.store.delivered(event.id);
        else this.store.retryLater(event.id, event.attempts + 1, `HTTP ${res.status}`);
      } catch (err) {
        this.store.retryLater(event.id, event.attempts + 1, (err as Error).message);
      }
    }
  }

  private prune(): void {
    const { dropped } = this.store.prune(7);
    if (dropped > 0) this.config.log?.(`[relay] ${dropped} receipt(s) never accepted by the platform were dropped after 7 days`);
  }

  /* --- HTTP ---------------------------------------------------------------- */

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://relay");
      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, {
          ok: true,
          bound: this.session.bound,
          lastBindError: this.session.lastBindError || null,
          receiptsWaiting: this.store.pendingEvents(),
          unmatchedReceipts: this.store.unmatchedReceipts(),
        });
      }
      if (!authorized(req.headers.authorization, this.config.apiToken)) {
        return json(res, 401, { error: "unauthorized" });
      }
      if (req.method === "POST" && url.pathname === "/messages") {
        const body = await readJson(req);
        const input = validate(body);
        if (!input) return json(res, 400, { error: "A key, a Philippine mobile number (639…) and a message are required." });
        return json(res, 200, await this.submit(input));
      }
      const match = /^\/messages\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && match) {
        const found = this.store.getSubmission(decodeURIComponent(match[1]!));
        if (!found) return json(res, 404, { outcome: "NOT_FOUND" });
        if (found.state === "ACCEPTED") return json(res, 200, { outcome: "ACCEPTED", reference: found.reference });
        if (found.state === "REJECTED") return json(res, 200, { outcome: "REJECTED", code: found.detail });
        return json(res, 200, { outcome: "UNKNOWN", code: found.detail });
      }
      return json(res, 404, { error: "not found" });
    } catch (err) {
      this.config.log?.(`[relay] request failed: ${(err as Error).message}`);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  }
}

/* --- Helpers ---------------------------------------------------------------- */

function notSent(code: string, message: string): SubmitResult {
  return { outcome: "REJECTED", commandStatus: null, code, message, retryable: true };
}

/** "ESME_RTHROTTLED (0x00000058)", or the hex alone for a code we have no name for. */
export function statusCode(status: number): string {
  const name = Object.entries(STATUS).find(([, value]) => value === status)?.[0];
  const hex = `0x${status.toString(16).padStart(8, "0")}`;
  return name ? `${name} (${hex})` : hex;
}

export function signature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

function authorized(header: string | undefined, token: string): boolean {
  if (!token) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function validate(body: unknown): { key: string; to: string; from: string; text: string } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const key = typeof b.key === "string" ? b.key : "";
  const to = typeof b.to === "string" ? b.to.trim() : "";
  const from = typeof b.from === "string" ? b.from.trim() : "";
  const text = typeof b.text === "string" ? b.text : "";
  if (!key || key.length > 200) return null;
  if (!/^\+?639\d{9}$/.test(to)) return null;
  if (!text || text.length > 2000 || from.length > 20) return null;
  return { key, to, from, text };
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
