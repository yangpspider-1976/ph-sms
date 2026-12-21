import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db } from "@/server/db";
import {
  abuseComplaints,
  auditEvents,
  campaigns,
  contacts,
  campaignDrafts,
  mailSink,
  messageItems,
  notifications,
  providerEvents,
  quotes,
  senderDocuments,
  senderIdentities,
  sessions,
} from "@/server/db/schema";
import { MOCK_DEFAULTS, type AppConfig } from "@/server/config";
import { getEffectiveConfig } from "@/server/domain/app-config";
import { expireImports } from "@/server/domain/contacts";
import { recordAudit } from "@/server/audit";

/**
 * Retention.
 *
 * Each class of data has its own window, because they are not the same kind of
 * record:
 *
 *  - uploads and rejected rows go first, and quickly;
 *  - message detail is reduced, not deleted: the per-recipient number and error
 *    detail are dropped while the campaign's totals survive, so reports and the
 *    ledger still reconcile;
 *  - suppression is kept far longer than contacts on purpose. An opt-out has to
 *    outlive the contact record it came from, or deleting a contact would
 *    quietly revive consent;
 *  - the papers attached to a sender ID stay while the application waits, and
 *    their window starts at the decision. The decision itself is kept.
 *
 * Restoring a backup can bring deleted data back. That is a real gap and it
 * belongs in the restore procedure, not in this job — see README.
 */

export type RetentionSummary = {
  contactsExpired: number;
  importsExpired: number;
  senderDocumentsDeleted: number;
  messageDetailRedacted: number;
  providerEventsDeleted: number;
  auditEventsDeleted: number;
  sessionsDeleted: number;
  notificationsDeleted: number;
  mailSinkDeleted: number;
};

export async function runRetention(
  override?: AppConfig,
  now: Date = new Date(),
): Promise<RetentionSummary> {
  const config = override ?? await getEffectiveConfig();
  const days = (n: number) => new Date(now.getTime() - n * 86_400_000);

  const importsExpired = await db.transaction((tx) => expireImports(tx, now));
  const expiredContacts = await db.delete(contacts)
    .where(lt(contacts.updatedAt, days(config.contactRetentionDays)))
    .returning({ id: contacts.id });

  // An application that is waiting (again) has no decision date.
  const decidedLongAgo = db
    .select({ id: senderIdentities.id })
    .from(senderIdentities)
    .where(lt(senderIdentities.decidedAt, days(config.senderDocumentRetentionDays)));
  const documentsDeleted = await db
    .delete(senderDocuments)
    .where(inArray(senderDocuments.senderIdentityId, decidedLongAgo))
    .returning({ id: senderDocuments.id });

  /* --- Message detail ---------------------------------------------------- */

  // Redact rather than delete: the campaign's counts and the ledger must still
  // add up after this runs.
  const detailCutoff = days(config.messageDetailRetentionDays);
  await db.delete(campaignDrafts).where(lt(campaignDrafts.updatedAt, detailCutoff));
  const redacted = await db
    .update(messageItems)
    .set({
      numberEncrypted: "",
      bodyEncrypted: null,
      errorCode: null,
      updatedAt: now,
    })
    .where(
      and(
        lt(messageItems.createdAt, detailCutoff),
        inArray(messageItems.submissionStatus, ["ACCEPTED", "REJECTED", "CANCELLED", "EXCLUDED"]),
        sql`${messageItems.numberEncrypted} <> ''`,
      ),
    )
    .returning({ id: messageItems.id });

  // Resolved names/custom fields are personal data too; expire the priced copy.
  await db.update(quotes).set({ recipientSnapshot: "", messageSnapshot: null, messageSnapshotHash: null })
    .where(and(lt(quotes.createdAt, detailCutoff), lt(quotes.expiresAt, now), sql`${quotes.recipientSnapshot} <> ''`));

  /* --- Provider events --------------------------------------------------- */

  // Processed callbacks are dropped; quarantined ones are kept, because they
  // are unresolved and an operator still needs them.
  const providerDeleted = await db
    .delete(providerEvents)
    .where(
      and(
        lt(providerEvents.receivedAt, detailCutoff),
        eq(providerEvents.quarantined, false),
        isNotNull(providerEvents.processedAt),
      ),
    )
    .returning({ id: providerEvents.id });

  /* --- Audit, sessions, notifications, mail ------------------------------ */

  await db.delete(abuseComplaints).where(and(eq(abuseComplaints.status, "RESOLVED"),
    lt(abuseComplaints.updatedAt, days(config.auditRetentionDays))));
  const auditDeleted = await db
    .delete(auditEvents)
    .where(lt(auditEvents.createdAt, days(config.auditRetentionDays)))
    .returning({ id: auditEvents.id });

  const sessionsDeleted = await db
    .delete(sessions)
    .where(lt(sessions.expiresAt, now))
    .returning({ id: sessions.id });

  const notificationsDeleted = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, days(config.auditRetentionDays)))
    .returning({ id: notifications.id });

  const mailDeleted = await db
    .delete(mailSink)
    .where(lt(mailSink.createdAt, days(7)))
    .returning({ id: mailSink.id });

  const summary: RetentionSummary = {
    contactsExpired: expiredContacts.length,
    importsExpired,
    senderDocumentsDeleted: documentsDeleted.length,
    messageDetailRedacted: redacted.length,
    providerEventsDeleted: providerDeleted.length,
    auditEventsDeleted: auditDeleted.length,
    sessionsDeleted: sessionsDeleted.length,
    notificationsDeleted: notificationsDeleted.length,
    mailSinkDeleted: mailDeleted.length,
  };

  // The run itself is recorded, so there is evidence the policy is being applied.
  await recordAudit({
    action: "retention.run",
    actorKind: "SYSTEM",
    objectType: "retention",
    metadata: { ...summary },
  });

  return summary;
}

/** Campaigns whose message detail has been redacted, for the reports UI. */
export async function redactedCampaignCount(config: AppConfig = MOCK_DEFAULTS): Promise<number> {
  const cutoff = new Date(Date.now() - config.messageDetailRetentionDays * 86_400_000);
  const rows = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(campaigns)
    .where(lt(campaigns.createdAt, cutoff));
  return rows[0]?.n ?? 0;
}
