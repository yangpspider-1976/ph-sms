import type { Metadata } from "next";
import Link from "next/link";
import { requireOrgContext } from "@/server/auth/context";
import { dispatchDueOnVisit } from "@/server/jobs/dispatch-after-response";
import { listDrafts } from "@/server/domain/drafts";
import { listCampaignsForOrg } from "@/server/domain/campaigns";
import { formatCentavos } from "@/server/config";
import {
  ButtonLink,
  Card,
  DataTable,
  EmptyState,
  PageHeader,
  Pill,
  type Tone,
} from "@/components/ui";
import { IconMegaphone } from "@/components/icons";
import { getDictionary, getI18n } from "@/i18n/server";
import { formatDateTime } from "@/i18n/format";
import { campaignName } from "@/i18n/campaign-name";
import { CampaignsTabs } from "./campaigns-tabs";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getDictionary();
  return { title: t.campaigns.metaTitle };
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

export default async function CampaignsPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string }>;
}) {
  const { t, locale } = await getI18n();

  const ctx = await requireOrgContext();
  dispatchDueOnVisit();
  const { filter } = await searchParams;
  const orgId = ctx.org.organizationId;

  const scheduledOnly = filter === "scheduled";
  const [rows, drafts] = await Promise.all([
    listCampaignsForOrg(orgId, { scheduledOnly }),
    !scheduledOnly && ctx.can("campaign.create") ? listDrafts(orgId, ctx.user.id) : [],
  ]);

  return (
    <>
      <PageHeader
        title={t.campaigns.title}
        description={t.campaigns.subheading}
        action={
          ctx.can("campaign.send") ? <ButtonLink href="/app/send">{t.nav.send}</ButtonLink> : null
        }
      />

      <CampaignsTabs t={t} current="/app/campaigns" />

      <div className="mb-5 flex">
        <FilterTab href="/app/campaigns" active={!scheduledOnly} label={t.campaigns.filterAll} />
        <FilterTab href="/app/campaigns?filter=scheduled" active={scheduledOnly} label={t.campaigns.filterScheduled} />
      </div>

      {drafts.length > 0 ? <Card className="mb-5 p-5">
        <h2 className="card-title">{t.send.drafts}</h2>
        <ul>{drafts.map(d => <li key={d.id}><Link className="text-brand-700 underline" href={`/app/send?draftId=${d.id}`}>{d.name}</Link></li>)}</ul>
      </Card> : null}
      <Card>
        {rows.length === 0 ? (
          <EmptyState
            title={scheduledOnly ? t.campaigns.nothingScheduledTitle : t.campaigns.noneTitle}
            description={
              scheduledOnly
                ? t.campaigns.nothingScheduledBody
                : t.campaigns.noneBody
            }
            icon={<IconMegaphone size={20} />}
            action={
              ctx.can("campaign.send") ? (
                <ButtonLink href="/app/send" size="sm">
                  {t.dashboard.sendFirst}
                </ButtonLink>
              ) : null
            }
          />
        ) : (
          <DataTable>
            <thead>
              <tr>
                <th>{t.campaigns.colCampaign}</th>
                <th>{t.campaigns.colStatus}</th>
                <th>{t.campaigns.colRecipients}</th>
                <th>{t.campaigns.colAccepted}</th>
                <th>{t.campaigns.colDelivered}</th>
                <th>{t.campaigns.colReserved}</th>
                <th>{t.campaigns.colWhen}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const name = campaignName(row, t, locale);
                return (
                  <tr key={row.id}>
                    <td className="cell-title" title={name}>
                      <Link href={`/app/campaigns/${row.id}`} className="hover:text-brand-700">
                        {name}
                      </Link>
                    </td>
                    <td>
                      <Pill tone={TONE[row.status] ?? "neutral"}>{t.status.campaign[row.status]}</Pill>
                    </td>
                    <td>{row.includedCount}</td>
                    <td>{row.accepted}</td>
                    <td>{row.delivered}</td>
                    <td>{formatCentavos(row.cost)}</td>
                    <td className="whitespace-nowrap text-muted">
                      {formatDateTime(row.scheduledAt ?? row.createdAt, locale)}
                    </td>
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

function FilterTab({
  href,
  active,
  label,
}: {
  href: string;
  active: boolean;
  label: string;
}) {
  // Text filters split by thin rules; the current one is slate navy and bold.
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={
        "relative px-5 py-1.5 text-[16px] first:pl-0 after:absolute after:right-0 after:top-1/2 after:h-4 after:w-px after:-translate-y-1/2 after:bg-line-strong last:after:hidden " +
        (active ? "font-bold text-navy-800" : "text-muted hover:text-ink")
      }
    >
      {label}
    </Link>
  );
}
