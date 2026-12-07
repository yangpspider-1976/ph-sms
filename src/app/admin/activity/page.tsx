import type { Metadata } from "next";
import Link from "next/link";
import { CampaignOperations } from "./campaign-operations";
import { isUuid } from "@/server/uuid";
import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/server/db";
import { auditEvents, campaigns, dispatchJobs, messageItems, organizations, providerEvents } from "@/server/db/schema";
import { requirePlatformAdmin } from "@/server/auth/context";
import {
  Card,
  CardHeader,
  DataTable,
  EmptyState,
  Notice,
  PageHeader,
  Pill,
  Stat,
  type Tone,
} from "@/components/ui";
import { IconChat } from "@/components/icons";
import { getDictionary, getI18n } from "@/i18n/server";
import { formatDateTime } from "@/i18n/format";
import { campaignName } from "@/i18n/campaign-name";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getDictionary();
  return { title: t.admin.activity.title };
}
export const dynamic = "force-dynamic";

const TONE: Record<string, Tone> = {
  DRAFT: "neutral",
  PENDING_APPROVAL: "warning",
  SCHEDULED: "success",
  QUEUED: "info",
  PROCESSING: "info",
  PAUSED_REVIEW: "warning",
  FINISHED: "success",
  CANCELLED: "neutral",
};

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ campaignId?: string }> }) {
  const { t, locale } = await getI18n();

  await requirePlatformAdmin();

  const { campaignId } = await searchParams;
  const [selected] = campaignId && isUuid(campaignId) ? await db.select().from(campaigns).where(eq(campaigns.id, campaignId)) : [];
  const notes = selected ? await db.select().from(auditEvents).where(eq(auditEvents.objectId, selected.id))
    .orderBy(desc(auditEvents.createdAt)).limit(50) : [];
  const [rows, totals, jobs, quarantined] = await Promise.all([
    db
      .select({
        id: campaigns.id,
        name: campaigns.name,
        isTestSend: campaigns.isTestSend,
        status: campaigns.status,
        includedCount: campaigns.includedCount,
        createdAt: campaigns.createdAt,
        organizationName: organizations.name,
        accepted: sql<number>`(
          select count(*) from ${messageItems}
          where ${messageItems.campaignId} = ${campaigns.id}
            and ${messageItems.submissionStatus} = 'ACCEPTED')::int`,
        unresolved: sql<number>`(
          select count(*) from ${messageItems}
          where ${messageItems.campaignId} = ${campaigns.id}
            and ${messageItems.submissionStatus} in ('UNKNOWN','SUBMITTING'))::int`,
      })
      .from(campaigns)
      .innerJoin(organizations, eq(organizations.id, campaigns.organizationId))
      .orderBy(desc(campaigns.createdAt))
      .limit(50),
    db
      .select({
        accepted: sql<number>`count(*) filter (where ${messageItems.submissionStatus} = 'ACCEPTED')::int`,
        unresolved: sql<number>`count(*) filter (where ${messageItems.submissionStatus} in ('UNKNOWN','SUBMITTING'))::int`,
        delivered: sql<number>`count(*) filter (where ${messageItems.deliveryStatus} = 'DELIVERED')::int`,
      })
      .from(messageItems),
    db
      .select({
        pending: sql<number>`count(*) filter (where ${dispatchJobs.status} in ('PENDING','CLAIMED'))::int`,
        paused: sql<number>`count(*) filter (where ${dispatchJobs.status} = 'PAUSED')::int`,
        failed: sql<number>`count(*) filter (where ${dispatchJobs.status} = 'FAILED')::int`,
      })
      .from(dispatchJobs),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(providerEvents)
      .where(eq(providerEvents.quarantined, true)),
  ]);

  const counts = totals[0] ?? { accepted: 0, unresolved: 0, delivered: 0 };
  const queue = jobs[0] ?? { pending: 0, paused: 0, failed: 0 };
  const quarantinedCount = quarantined[0]?.n ?? 0;

  return (
    <>
      <PageHeader
        title={t.admin.activity.title}
        description={t.admin.activity.subheading}
      />

      {selected ? <Card className="mb-5 p-5">
        <h2 className="card-title">{campaignName(selected, t, locale)}</h2>
        <p className="my-3 whitespace-pre-wrap">{selected.body}</p>
        <p>{selected.approvalReason}</p>
        <CampaignOperations id={selected.id} status={selected.status} />
        {notes.filter(note => note.actorKind === "PLATFORM_ADMIN" && (note.metadata?.note || note.action === "campaign.rejected")).map(note => (
          <p key={note.id}>{formatDateTime(note.createdAt, locale)} · {String(note.metadata?.note ?? note.metadata?.reason ?? "")}</p>
        ))}
      </Card> : null}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <Stat label={t.admin.activity.statAccepted} value={counts.accepted} />
        <Stat label={t.admin.activity.statDelivered} value={counts.delivered} hint={t.admin.activity.statDeliveredHint} />
        <Stat
          label={t.admin.activity.statUnresolved}
          value={counts.unresolved}
          tone={counts.unresolved > 0 ? "warning" : "neutral"}
          hint={t.admin.activity.statUnresolvedHint}
        />
        <Stat label={t.admin.activity.statQueued} value={queue.pending} />
        <Stat
          label={t.admin.activity.statPaused}
          value={queue.paused + queue.failed}
          tone={queue.paused + queue.failed > 0 ? "warning" : "neutral"}
        />
      </div>

      {counts.unresolved > 0 || quarantinedCount > 0 ? (
        <div className="mt-5 max-w-3xl">
          <Notice tone="warning" title={t.admin.activity.needsOperator}>
            {counts.unresolved > 0 ? `${t.adminExtra.unresolvedNotice(counts.unresolved)} ` : ""}
            {quarantinedCount > 0 ? t.adminExtra.quarantinedNotice(quarantinedCount) : ""}
          </Notice>
        </div>
      ) : null}

      <Card className="mt-5">
        <CardHeader
          title={t.admin.activity.recentTitle}
          description={t.admin.activity.recentDescription}
        />
        {rows.length === 0 ? (
          <EmptyState
            title={t.admin.activity.emptyTitle}
            description={t.admin.activity.emptyBody}
            icon={<IconChat size={20} />}
          />
        ) : (
                      <DataTable>
              <thead>
                <tr>
                  <th>{t.admin.colCampaign}</th>
                  <th>{t.admin.colOrganization}</th>
                  <th>{t.admin.colStatus}</th>
                  <th>{t.admin.colRecipients}</th>
                  <th>{t.admin.colAccepted}</th>
                  <th>{t.admin.colUnresolved}</th>
                  <th>{t.admin.colCreated}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const name = campaignName(row, t, locale);
                  return (
                    <tr key={row.id}>
                      <td className="cell-title" title={name}>
                        <Link className="text-brand-700 underline" href={`/admin/activity?campaignId=${row.id}`}>{name}</Link>
                      </td>
                      <td className="cell-title text-muted" title={row.organizationName}>
                        {row.organizationName}
                      </td>
                      <td>
                        <Pill tone={TONE[row.status] ?? "neutral"}>
                          {t.status.campaign[row.status]}
                        </Pill>
                      </td>
                      <td>{row.includedCount}</td>
                      <td>{row.accepted}</td>
                      <td className={row.unresolved > 0 ? "font-semibold text-warning-fg" : "text-muted"}>
                        {row.unresolved}
                      </td>
                      <td className="whitespace-nowrap text-muted">{formatDateTime(row.createdAt, locale)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </DataTable>
        )}
      </Card>
    </>
  );
}
