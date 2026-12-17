import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, db, resetDb } from "@/test/db";
import { createTenant, NUMBERS, type Tenant } from "@/test/fixtures";
import { campaigns, dispatchJobs, messageItems } from "@/server/db/schema";
import { MOCK_DEFAULTS } from "@/server/config";
import { MockSmsProvider, setSmsProvider, type ProviderCapabilities } from "@/server/providers/sms";
import { dispatchCampaign, runNextJob } from "@/server/jobs/dispatch";
import { markMissingReceipts } from "@/server/jobs/delivery";
import { issueQuote, QuoteError } from "./quote";
import { submitCampaign } from "./submit";
import { setConfigValue, setPromotionalSelfService } from "./app-config";
import { formatHour, nextWindowStart, withinWindow } from "./sending-hours";
import { validateMessageBody } from "./segments";

/** A UTC instant from a Manila wall-clock time (UTC+8, no daylight saving). */
const manila = (iso: string) => new Date(`${iso}+08:00`);
const DAYTIME = { startHour: 7, endHour: 21 };

afterAll(closeDb);

describe("the promotional sending window", () => {
  it("is open from 7:00 AM up to, not including, 9:00 PM Manila time", () => {
    expect(withinWindow(manila("2026-12-14T06:59:00"), DAYTIME)).toBe(false);
    expect(withinWindow(manila("2026-12-14T07:00:00"), DAYTIME)).toBe(true);
    expect(withinWindow(manila("2026-12-14T20:59:00"), DAYTIME)).toBe(true);
    expect(withinWindow(manila("2026-12-14T21:00:00"), DAYTIME)).toBe(false);
  });

  it("reopens at the next 7:00 AM", () => {
    expect(nextWindowStart(manila("2026-12-14T22:30:00"), DAYTIME)).toEqual(manila("2026-12-15T07:00:00"));
    expect(nextWindowStart(manila("2026-12-15T03:00:00"), DAYTIME)).toEqual(manila("2026-12-15T07:00:00"));
    const inside = manila("2026-12-15T09:00:00");
    expect(nextWindowStart(inside, DAYTIME)).toBe(inside);
  });

  it("wraps past midnight when the start is after the end", () => {
    const night = { startHour: 22, endHour: 6 };
    expect(withinWindow(manila("2026-12-14T23:00:00"), night)).toBe(true);
    expect(withinWindow(manila("2026-12-15T05:00:00"), night)).toBe(true);
    expect(withinWindow(manila("2026-12-15T12:00:00"), night)).toBe(false);
  });

  it("names hours the way the message shows them", () => {
    expect([formatHour(7), formatHour(12), formatHour(21), formatHour(0)]).toEqual(["7:00 AM", "12:00 PM", "9:00 PM", "12:00 AM"]);
  });
});

describe("emoji", () => {
  const rules = { maxSegments: 6, supportsNonBmp: false, supportsUnicode: true, supportsEmoji: false };

  it("are refused when the provider cannot send them, including ones inside the basic plane", () => {
    for (const body of ["Thanks 😀", "Done ✅", "Love ❤️", "Star ⭐"]) {
      expect(validateMessageBody(body, rules)).toMatchObject({ ok: false, code: "UNSUPPORTED_EMOJI" });
    }
  });

  it("leave ordinary Unicode and text symbols alone", () => {
    for (const body of ["Sale: ₱100 off", "© Shop ™", "Salamat po! Ñ", "안녕하세요"]) {
      expect(validateMessageBody(body, rules)).toEqual({ ok: true });
    }
  });
});

/** The mock, but with Bliply's sending window. */
class WindowedProvider extends MockSmsProvider {
  override readonly capabilities: ProviderCapabilities = { ...new MockSmsProvider().capabilities, limitsPromotionalHours: true };
}

/** Manila's current hour, for windows that are open or shut right now. */
function manilaHourNow(): number {
  return new Date(Date.now() + 8 * 3600_000).getUTCHours();
}
const shutNow = () => {
  const start = (manilaHourNow() + 2) % 24;
  return { promotionalSendStartHour: start, promotionalSendEndHour: start + 1 };
};
const openNow = () => ({ promotionalSendStartHour: manilaHourNow(), promotionalSendEndHour: manilaHourNow() + 1 });

describe("promotional sends outside the window", () => {
  let tenant: Tenant;

  beforeEach(async () => {
    await resetDb();
    tenant = await createTenant();
  });
  afterEach(() => setSmsProvider(null));

  async function queuedCampaign(): Promise<string> {
    const quote = await issueQuote({
      organizationId: tenant.organizationId, userId: tenant.userId, senderIdentityId: tenant.senderIdentityId,
      purpose: "INFORMATIONAL", body: "New stock is in.", rawRecipients: [NUMBERS.ok(1)],
    });
    const { campaignId } = await submitCampaign({
      quoteId: quote.id, organizationId: tenant.organizationId, userId: tenant.userId,
      name: "Window test", idempotencyKey: `window-${Date.now()}`,
    });
    // Purpose is fixed at quote time; set directly to test dispatch alone.
    await db.update(campaigns).set({ purpose: "PROMOTIONAL" }).where(eq(campaigns.id, campaignId));
    return campaignId;
  }

  it("are refused at quote time, with the hours, when the provider has a window", async () => {
    setSmsProvider(new WindowedProvider());
    await setPromotionalSelfService({ enabled: true, actorUserId: tenant.userId });
    const attempt = issueQuote({
      organizationId: tenant.organizationId, userId: tenant.userId, senderIdentityId: tenant.senderIdentityId,
      purpose: "PROMOTIONAL", body: "Big sale today!", rawRecipients: [NUMBERS.ok(1)],
      config: { ...MOCK_DEFAULTS, ...shutNow() },
    });
    await expect(attempt).rejects.toBeInstanceOf(QuoteError);
    await expect(attempt).rejects.toMatchObject({ code: "SCHEDULE_INVALID", message: expect.stringMatching(/^Promotional messages can only be sent between/) });
  });

  it("wait, untouched, until the window opens", async () => {
    const campaignId = await queuedCampaign();
    const summary = await dispatchCampaign(campaignId, {
      provider: new WindowedProvider(),
      config: { ...MOCK_DEFAULTS, ...shutNow() },
    });
    expect(summary.attempted).toBe(0);
    expect(summary.deferredUntil!.getTime()).toBeGreaterThan(Date.now());
    const [item] = await db.select().from(messageItems).where(eq(messageItems.campaignId, campaignId));
    expect(item!.submissionStatus).toBe("PENDING");
  });

  it("put the job to sleep until the window opens, without spending an attempt", async () => {
    const campaignId = await queuedCampaign();
    setSmsProvider(new WindowedProvider());
    const shut = shutNow();
    await setConfigValue({ key: "promotionalSendStartHour", value: shut.promotionalSendStartHour, actorUserId: tenant.userId });
    await setConfigValue({ key: "promotionalSendEndHour", value: shut.promotionalSendEndHour, actorUserId: tenant.userId });

    expect(await runNextJob("window-test")).toBe(true);
    const [job] = await db.select().from(dispatchJobs).where(eq(dispatchJobs.campaignId, campaignId));
    expect(job).toMatchObject({ status: "PENDING", attempts: 0, leaseOwner: null });
    expect(withinWindow(job!.runAt, { startHour: shut.promotionalSendStartHour, endHour: shut.promotionalSendEndHour })).toBe(true);
  });

  it("go out normally inside the window, and informational sends ignore it", async () => {
    const campaignId = await queuedCampaign();
    const open = await dispatchCampaign(campaignId, { provider: new WindowedProvider(), config: { ...MOCK_DEFAULTS, ...openNow() } });
    expect(open.deferredUntil).toBeUndefined();

    await db.update(campaigns).set({ purpose: "INFORMATIONAL" }).where(eq(campaigns.id, campaignId));
    const info = await dispatchCampaign(campaignId, { provider: new WindowedProvider(), config: { ...MOCK_DEFAULTS, ...shutNow() } });
    expect(info.deferredUntil).toBeUndefined();
  });
});

describe("missing receipts", () => {
  let tenant: Tenant;
  beforeEach(async () => {
    await resetDb();
    tenant = await createTenant();
  });

  it("are shown as 'no receipt' once the cut-off has passed", async () => {
    const quote = await issueQuote({
      organizationId: tenant.organizationId, userId: tenant.userId, senderIdentityId: tenant.senderIdentityId,
      purpose: "INFORMATIONAL", body: "Your order is ready.", rawRecipients: [NUMBERS.noReceipt, NUMBERS.ok(2)],
    });
    const { campaignId } = await submitCampaign({
      quoteId: quote.id, organizationId: tenant.organizationId, userId: tenant.userId,
      name: "Receipt cut-off", idempotencyKey: `cutoff-${Date.now()}`,
    });
    await dispatchCampaign(campaignId, { provider: new MockSmsProvider() });

    expect(await markMissingReceipts(72)).toBe(0);
    await db.update(messageItems).set({ acceptedAt: new Date(Date.now() - 73 * 3600_000) }).where(eq(messageItems.campaignId, campaignId));
    expect(await markMissingReceipts(72)).toBe(2);

    const rows = await db.select().from(messageItems).where(eq(messageItems.campaignId, campaignId));
    expect(rows.every((r) => r.deliveryStatus === "UNAVAILABLE")).toBe(true);
  });
});
