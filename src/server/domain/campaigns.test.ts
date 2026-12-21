import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { closeDb, db, resetDb } from "@/test/db";
import { createTenant, NUMBERS, type Tenant } from "@/test/fixtures";
import { messageItems } from "@/server/db/schema";
import { numberHash } from "@/server/security/crypto";
import { campaignSummaryForOrg, listCampaignsForOrg } from "./campaigns";
import { issueQuote } from "./quote";
import { submitCampaign } from "./submit";

/**
 * The Campaigns list counts each campaign's accepted and delivered messages in
 * a subquery. It showed 0 for every campaign until December 2026: Drizzle
 * leaves the table name off columns in a query without joins, so the subquery
 * compared a message's campaign with the message's own id. Campaigns with
 * different counts, side by side, are what catch that.
 */

const BODY = "Your order is ready for pickup until 8pm today.";

beforeEach(resetDb);
afterAll(closeDb);

async function campaignFor(tenant: Tenant, name: string, recipients: string[]): Promise<string> {
  const quote = await issueQuote({
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    senderIdentityId: tenant.senderIdentityId,
    purpose: "INFORMATIONAL",
    body: BODY,
    rawRecipients: recipients,
  });
  const { campaignId } = await submitCampaign({
    quoteId: quote.id,
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    name,
    idempotencyKey: name,
  });
  return campaignId;
}

async function settle(
  campaignId: string,
  number: string,
  state: Partial<typeof messageItems.$inferInsert>,
): Promise<void> {
  const changed = await db
    .update(messageItems)
    .set(state)
    .where(and(eq(messageItems.campaignId, campaignId), eq(messageItems.numberHash, numberHash(number))))
    .returning({ id: messageItems.id });
  expect(changed).toHaveLength(1);
}

describe("the Campaigns list", () => {
  it("counts each campaign's own accepted and delivered messages", async () => {
    const tenant = await createTenant();
    const other = await createTenant();
    const three = await campaignFor(tenant, "three", [NUMBERS.ok(1), NUMBERS.ok(2), NUMBERS.ok(3)]);
    const one = await campaignFor(tenant, "one", [NUMBERS.ok(4)]);
    const none = await campaignFor(tenant, "none", [NUMBERS.ok(5)]);
    const foreign = await campaignFor(other, "foreign", [NUMBERS.ok(6)]);

    await settle(three, NUMBERS.ok(1), { submissionStatus: "ACCEPTED", deliveryStatus: "DELIVERED" });
    await settle(three, NUMBERS.ok(2), { submissionStatus: "ACCEPTED" });
    await settle(three, NUMBERS.ok(3), { submissionStatus: "REJECTED" });
    await settle(one, NUMBERS.ok(4), { submissionStatus: "ACCEPTED" });
    await settle(foreign, NUMBERS.ok(6), { submissionStatus: "ACCEPTED", deliveryStatus: "DELIVERED" });

    const rows = await listCampaignsForOrg(tenant.organizationId);
    const counts = Object.fromEntries(rows.map((r) => [r.name, [r.accepted, r.delivered]]));
    expect(counts).toEqual({ three: [2, 1], one: [1, 0], none: [0, 0] });

    // The list and the campaign's own page must agree.
    for (const row of rows) {
      const page = await campaignSummaryForOrg(row.id, tenant.organizationId);
      expect([row.accepted, row.delivered]).toEqual([page.accepted, page.delivered]);
    }
    expect(rows.map((r) => r.id)).toEqual([none, one, three]);
  });
});
