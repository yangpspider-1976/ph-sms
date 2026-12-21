import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { closeDb, db, resetDb } from "@/test/db";
import { createTenant, type Tenant } from "@/test/fixtures";
import { ledgerEntries, messageItems, providerEvents, wallets } from "@/server/db/schema";
import { resetEnvForTests } from "@/server/env";
import { issueQuote } from "@/server/domain/quote";
import { submitCampaign } from "@/server/domain/submit";
import { healthReport } from "@/server/domain/health";
import { dispatchCampaign, reconcileUnknown } from "@/server/jobs/dispatch";
import { ingestDeliveryEvent, retryQuarantined } from "@/server/jobs/delivery";
import { startFakeSmsc, type FakeSmsc } from "../../../relay/fake-smsc.ts";
import { Relay } from "../../../relay/relay.ts";
import { BliplySmsProvider, mapReceipt } from "./bliply";

/**
 * The platform, the relay and a fake Bliply SMSC wired together: a campaign is
 * dispatched through the real adapter and relay, and the receipts come back
 * through the signed webhook into the real delivery ingestion.
 *
 * The fake SMSC decides by the number's last four digits (relay/fake-smsc.ts).
 */

const OK = "+639171110000";
const REFUSED_NUMBER = "+639171110001";
const NO_ANSWER = "+639171110002";
const BALANCE = "+639171110007";
const NO_RECEIPT = "+639171110099";

const TOKEN = "relay-token-".padEnd(40, "x");
const SECRET = "relay-signing-".padEnd(40, "y");

const saved = { ...process.env };
let smsc: FakeSmsc;
let relay: Relay;
let platform: http.Server;
let dir: string;
let provider: BliplySmsProvider;
let tenant: Tenant;

beforeAll(async () => {
  // The relay's receipts land here and go through the real ingestion path.
  platform = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      const outcome = await ingestDeliveryEvent(body, headers, provider);
      res.writeHead(outcome.status === "REJECTED" ? 401 : 200).end();
    });
  });
  await new Promise<void>((r) => platform.listen(0, "127.0.0.1", r));
});

afterAll(async () => {
  await new Promise<void>((r) => platform.close(() => r()));
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  dir = mkdtempSync(join(tmpdir(), "bliply-test-"));
  smsc = await startFakeSmsc({ systemId: "acct", password: "pw" });
  relay = new Relay({
    smpp: {
      host: "127.0.0.1", port: smsc.port, systemId: "acct", password: "pw",
      enquireLinkMs: 1_000, responseTimeoutMs: 400, window: 5, tps: 200,
      sourceTon: 5, sourceNpi: 0, destTon: 1, destNpi: 1, charset: "gsm",
    },
    apiToken: TOKEN,
    deliveryUrl: `http://127.0.0.1:${(platform.address() as { port: number }).port}/api/webhooks/sms`,
    signingSecret: SECRET,
    dataPath: join(dir, "relay.sqlite"),
    listenHost: "127.0.0.1",
    listenPort: 0,
  });
  const { port } = await relay.start();
  await until(() => relay.session.bound);

  process.env.PARTNER_SMS_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.PARTNER_SMS_API_KEY = TOKEN;
  process.env.PARTNER_SMS_WEBHOOK_SECRET = SECRET;
  process.env.PARTNER_SMS_TIMEOUT_MS = "5000";
  resetEnvForTests();
  provider = new BliplySmsProvider();
  tenant = await createTenant();
});

afterEach(async () => {
  await relay.stop();
  await smsc.close();
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...saved };
  resetEnvForTests();
});

async function sendCampaign(numbers: string[], body = "Your order is ready for pickup.") {
  const quote = await issueQuote({
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    senderIdentityId: tenant.senderIdentityId,
    purpose: "INFORMATIONAL",
    body,
    rawRecipients: numbers,
  });
  const { campaignId } = await submitCampaign({
    quoteId: quote.id,
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    name: "Bliply test",
    idempotencyKey: `bliply-${Date.now()}-${Math.random()}`,
  });
  const summary = await dispatchCampaign(campaignId, { provider });
  return { campaignId, summary };
}

const items = (campaignId: string) =>
  db.select().from(messageItems).where(eq(messageItems.campaignId, campaignId));

/**
 * The message once its receipt has taken effect. The fake SMSC answers within
 * 20 ms, so the receipt can arrive before the send result is saved; the worker's
 * sweep, repeated here, is what applies one that did.
 */
async function settled(campaignId: string) {
  const end = Date.now() + 5_000;
  for (;;) {
    await retryQuarantined(provider);
    const [item] = await items(campaignId);
    if (item!.deliveryStatus !== "PENDING") return item!;
    if (Date.now() > end) throw new Error("No receipt took effect");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function signedReceipt(receipt: { reference: string; stat: string; err: string }) {
  const body = JSON.stringify({ eventId: `${receipt.reference}:${receipt.stat}`, ...receipt });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");
  return { body, headers: { "x-relay-timestamp": timestamp, "x-relay-signature": `sha256=${signature}` } };
}

describe("Bliply through the relay", () => {
  it("sends, charges on acceptance and records delivery from the signed receipt", async () => {
    const { campaignId, summary } = await sendCampaign([OK]);
    expect(summary).toMatchObject({ accepted: 1, rejected: 0, unknown: 0 });

    const item = await settled(campaignId);
    expect(item).toMatchObject({ submissionStatus: "ACCEPTED", deliveryStatus: "DELIVERED", charged: true, errorCode: "DELIVRD:000" });
    expect(item.partnerReference).toMatch(/^[0-9a-f-]{36}$/);
    expect(smsc.submitted[0]!.destinationAddr).toBe("639171110000");
  });

  it("refunds a message Bliply refused after accepting it, and raises the balance alert", async () => {
    const { campaignId } = await sendCampaign([BALANCE]);
    const item = await settled(campaignId);
    expect(item).toMatchObject({ deliveryStatus: "UNDELIVERED", charged: false, errorCategory: "BALANCE", errorCode: "REJECTD:007" });

    const refunds = await db.select().from(ledgerEntries).where(and(
      eq(ledgerEntries.organizationId, tenant.organizationId), eq(ledgerEntries.type, "REFUND"),
    ));
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ amountCentavos: item.costCentavos, campaignId });

    // The customer ends where they started: charged, then refunded.
    const [wallet] = await db.select().from(wallets).where(eq(wallets.organizationId, tenant.organizationId));
    expect(wallet!.postedBalanceCentavos).toBe(100_000);

    const report = await healthReport();
    expect(report.checks.find((c) => c.name === "provider_balance")).toMatchObject({ status: "failing", value: 1 });
    expect(report.alerts.some((a) => a.check === "provider_balance")).toBe(true);
  });

  it("still refunds a refusal that arrived before the send result was saved", async () => {
    // Accepted, and this number never gets a receipt of its own.
    const { campaignId } = await sendCampaign([NO_RECEIPT]);
    const [sent] = await items(campaignId);
    const reference = sent!.partnerReference!;
    const setReference = (partnerReference: string) =>
      db.update(messageItems).set({ partnerReference }).where(eq(messageItems.id, sent!.id));

    await setReference("not-saved-yet");
    const early = signedReceipt({ reference, stat: "REJECTD", err: "007" });
    expect((await ingestDeliveryEvent(early.body, early.headers, provider)).status).toBe("QUARANTINED");
    await setReference(reference);

    expect(await retryQuarantined(provider)).toBe(1);
    const [item] = await items(campaignId);
    expect(item).toMatchObject({ deliveryStatus: "UNDELIVERED", charged: false, errorCategory: "BALANCE", errorCode: "REJECTD:007" });
    const [wallet] = await db.select().from(wallets).where(eq(wallets.organizationId, tenant.organizationId));
    expect(wallet!.postedBalanceCentavos).toBe(100_000);

    // Once only, and nothing is left for an operator.
    expect(await retryQuarantined(provider)).toBe(0);
    expect(await db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "REFUND"))).toHaveLength(1);
    expect(await db.select().from(providerEvents).where(eq(providerEvents.quarantined, true))).toHaveLength(0);
  });

  it("does not refund twice when Bliply repeats a receipt", async () => {
    const { campaignId } = await sendCampaign([BALANCE]);
    const item = await settled(campaignId);

    const repeat = signedReceipt({ reference: item.partnerReference!, stat: "REJECTD", err: "007" });
    const again = await ingestDeliveryEvent(repeat.body, repeat.headers, provider);
    expect(again.status).toBe("DUPLICATE");

    const refunds = await db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "REFUND"));
    expect(refunds).toHaveLength(1);
  });

  it("releases the hold when Bliply refuses at submission", async () => {
    const { campaignId, summary } = await sendCampaign([REFUSED_NUMBER]);
    expect(summary).toMatchObject({ rejected: 1 });
    const [item] = await items(campaignId);
    expect(item).toMatchObject({ submissionStatus: "REJECTED", errorCategory: "RECIPIENT", charged: false });
  });

  it("keeps an unanswered submission UNKNOWN, holds its cost, and never resends it", async () => {
    const { campaignId, summary } = await sendCampaign([NO_ANSWER]);
    expect(summary).toMatchObject({ unknown: 1 });
    expect(await reconcileUnknown(campaignId, provider)).toBe(0);
    const [item] = await items(campaignId);
    expect(item).toMatchObject({ submissionStatus: "UNKNOWN", charged: false });
    expect(smsc.submitted).toHaveLength(0);
  });

  it("settles an UNKNOWN the relay did send, by asking it", async () => {
    // The platform's request timed out, but the relay got Bliply's answer.
    const { campaignId } = await sendCampaign([OK]);
    const [item] = await items(campaignId);
    const answer = await provider.querySubmission(item!.stableKey);
    expect(answer).toMatchObject({ outcome: "ACCEPTED", reference: item!.partnerReference });
  });

  it("refuses a receipt with a bad signature or an old timestamp", () => {
    const body = JSON.stringify({ eventId: "e", reference: "r", stat: "DELIVRD", err: "000" });
    const now = String(Math.floor(Date.now() / 1000));
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const sign = (ts: string) => `sha256=${createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex")}`;
    expect(provider.verifyAndMapDeliveryEvent(body, { "x-relay-timestamp": now, "x-relay-signature": sign(now) })).toMatchObject({ status: "DELIVERED" });
    expect(provider.verifyAndMapDeliveryEvent(body, { "x-relay-timestamp": now, "x-relay-signature": "sha256=00" })).toBeNull();
    expect(provider.verifyAndMapDeliveryEvent(body, { "x-relay-timestamp": old, "x-relay-signature": sign(old) })).toBeNull();
  });

  it("refuses emoji and promotional sends outside 7 AM–9 PM, as Bliply requires", () => {
    expect(provider.capabilities).toMatchObject({ supportsEmoji: false, limitsPromotionalHours: true, supportsQuery: true });
  });
});

describe("receipt mapping", () => {
  it("treats only REJECTD as a refusal, and files each error code", () => {
    expect(mapReceipt("e", "r", "REJECTD", "007")).toMatchObject({ status: "UNDELIVERED", refusedByProvider: true, category: "BALANCE" });
    expect(mapReceipt("e", "r", "REJECTD", "013")).toMatchObject({ refusedByProvider: true, category: "RECIPIENT" });
    expect(mapReceipt("e", "r", "REJECTD", "031")).toMatchObject({ refusedByProvider: true, category: "POLICY" });
    expect(mapReceipt("e", "r", "REJECTD", "999")).toMatchObject({ refusedByProvider: true, category: "PERMANENT" });
    expect(mapReceipt("e", "r", "UNDELIV", "001").refusedByProvider).toBeUndefined();
    expect(mapReceipt("e", "r", "EXPIRED", "001")).toMatchObject({ status: "EXPIRED" });
    expect(mapReceipt("e", "r", "ACCEPTD", "000")).toMatchObject({ status: "PENDING" });
  });
});

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}
