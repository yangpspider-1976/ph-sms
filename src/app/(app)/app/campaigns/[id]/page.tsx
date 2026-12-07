import { enServerText } from "@/i18n/locales/en-server-text";
import { notFound } from "next/navigation";
import { requireOrgContext } from "@/server/auth/context";
import { dispatchDueOnVisit } from "@/server/jobs/dispatch-after-response";
import { isUuid } from "@/server/uuid";
import {
  campaignSummaryForOrg,
  campaignCreditSummary,
  getCampaignForOrg,
  listCampaignItemsForOrg,
} from "@/server/domain/campaigns";
import { formatCentavos } from "@/server/config";
import {
  Card,
  CardHeader,
  DataTable,
  DetailRow,
  DownloadButton,
  Notice,
  PageHeader,
  Pill,
  Stat,
  type Tone,
} from "@/components/ui";
import { IconDownload } from "@/components/icons";
import { StopCampaignButton } from "./stop-button";
import { RefreshWhileSending } from "./refresh-while-sending";
import { getI18n } from "@/i18n/server";
import { formatDateTime } from "@/i18n/format";
import { campaignName } from "@/i18n/campaign-name";
import { localizeServerText } from "@/i18n/server-text";

export const dynamic = "force-dynamic";

const STATUS_TONE: Record<string, Tone> = {
  DRAFT: "neutral",
  PENDING_APPROVAL: "warning",
  SCHEDULED: "success",
  QUEUED: "info",
  PROCESSING: "info",
  PAUSED_REVIEW: "warning",
  FINISHED: "success",
  CANCELLED: "neutral",
};

const SUBMISSION_TONE: Record<string, Tone> = {
  PENDING: "neutral",
  SUBMITTING: "info",
  ACCEPTED: "success",
  REJECTED: "danger",
  UNKNOWN: "warning",
  CANCELLED: "neutral",
  EXCLUDED: "neutral",
};

export default async function CampaignDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { t, locale } = await getI18n();

  const { id } = await params;
  if (!isUuid(id)) notFound();
  const ctx = await requireOrgContext();
  const orgId = ctx.org.organizationId;
  // The layout's drain only runs on a full page load; arriving here from the
  // campaign list is a client-side navigation.
  dispatchDueOnVisit();

  // Scoped by organization: another tenant's id simply does not resolve. The
  // counts and items are scoped the same way, so they start alongside the
  // campaign instead of waiting for it — for someone else's id they match no
  // rows, and the page is "not found" all the same.
  const [campaign, counts, items, credits] = await Promise.all([
    getCampaignForOrg(id, orgId),
    campaignSummaryForOrg(id, orgId),
    listCampaignItemsForOrg(id, orgId),
    campaignCreditSummary(id, orgId),
  ]);
  if (!campaign) notFound();

  const requested = Math.max(campaign.requestedCount, campaign.includedCount +
    Object.values(campaign.exclusions).reduce((sum, count) => sum + count, 0));
  const stoppable = ["SCHEDULED", "QUEUED", "PROCESSING", "PAUSED_REVIEW"].includes(
    campaign.status,
  );
  const canStop = stoppable && ctx.can("campaign.cancel");
  // Every recipient's result, not only the rows the table below shows. Masked,
  // like the Contacts and opt-out exports.
  const canExport = ctx.can("reports.export.masked");
  const sending =
    campaign.status === "QUEUED" ||
    campaign.status === "PROCESSING" ||
    (campaign.status === "SCHEDULED" &&
      campaign.scheduledAt !== null &&
      campaign.scheduledAt <= new Date());

  return (
    <>
      {sending ? <RefreshWhileSending /> : null}
      <PageHeader
        title={campaignName(campaign, t, locale)}
        description={`${campaign.senderValueSnapshot} · ${t.status.purpose[campaign.purpose]} · ${
          campaign.encoding === "GSM7" ? "GSM-7" : t.common.unicode
        }`}
        action={
          canExport || canStop ? (
            <div className="flex flex-wrap items-center gap-3">
              {canExport ? (
                <DownloadButton href={`/app/exports?kind=campaign&campaignId=${campaign.id}`}>
                  <IconDownload size={15} /> {t.common.export}
                </DownloadButton>
              ) : null}
              {canStop ? <StopCampaignButton campaignId={campaign.id} /> : null}
            </div>
          ) : null
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-3">
        <Pill tone={STATUS_TONE[campaign.status] ?? "neutral"}>
          {t.status.campaign[campaign.status]}
        </Pill>
        {campaign.status === "FINISHED" ? (
          <span className="text-[12.5px] text-muted">
            {t.campaignDetail.finishedNote}
          </span>
        ) : null}
      </div>

      {campaign.status === "PENDING_APPROVAL" ? (
        <div className="mb-5">
          <Notice tone="warning" title={t.campaignDetail.heldTitle}>
            {localizeServerText(campaign.approvalReason, t) ?? t.campaignDetail.heldFallback}{" "}
            {campaign.platformReview ? localizeServerText(enServerText.platformReviewRequired, t) : t.campaignDetail.heldBody}
          </Notice>
        </div>
      ) : null}

      {campaign.rejectionReason ? (
        <div className="mb-5">
          <Notice tone="danger" title={t.campaignDetail.rejectedTitle}>
            {campaign.rejectionReason} {t.campaignDetail.rejectedBody}
          </Notice>
        </div>
      ) : null}

      {campaign.status === "PAUSED_REVIEW" ? (
        <div className="mb-5">
          <Notice tone="warning" title={t.campaignDetail.pausedTitle}>
            {localizeServerText(campaign.pausedReason, t) ?? t.campaignDetail.pausedFallback}{" "}
            {t.campaignDetail.pausedBody}
          </Notice>
        </div>
      ) : null}

      {campaign.status === "CANCELLED" ? (
        <div className="mb-5">
          <Notice tone="info" title={t.campaignDetail.stoppedTitle}>
            {t.campaignDetail.stoppedPrevented(counts.cancelled)}
            {counts.accepted > 0 ? t.campaignDetail.stoppedAccepted(counts.accepted) : ""}
            {counts.unresolved > 0 ? t.campaignDetail.stoppedUnresolved(counts.unresolved) : ""}
          </Notice>
        </div>
      ) : null}

      {counts.unresolved > 0 ? (
        <div className="mb-5">
          <Notice tone="warning" title={t.campaignDetail.unresolvedTitle(counts.unresolved)}>
            {t.campaignDetail.unresolvedBody}
          </Notice>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <Stat label={t.campaignDetail.statRecipients} value={campaign.includedCount} />
        <Stat label={t.campaignDetail.statAccepted} value={counts.accepted} tone="success" />
        <Stat label={t.campaignDetail.statDelivered} value={counts.delivered} hint={t.campaignDetail.statDeliveredHint} />
        <Stat label={t.campaignDetail.statNotDelivered} value={counts.undelivered + counts.rejected} />
        <Stat label={t.campaignDetail.statCharged} value={formatCentavos(counts.charged)} />
      </div>

      <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader
            title={t.campaignDetail.recipientsTitle}
            description={t.campaignDetail.recipientsDescription}
          />
                      <DataTable>
              <thead>
                <tr>
                  <th>{t.campaignDetail.colRecipient}</th>
                  <th>{t.campaignDetail.colSubmission}</th>
                  <th>{t.campaignDetail.colDelivery}</th>
                  <th>{t.campaignDetail.colSegments}</th>
                  <th>{t.campaignDetail.colCost}</th>
                  <th>{t.campaignDetail.colDetail}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className="font-mono text-[12.5px]">{item.numberMasked}</td>
                    <td>
                      <Pill tone={SUBMISSION_TONE[item.submissionStatus] ?? "neutral"}>
                        {t.status.submission[item.submissionStatus]}
                      </Pill>
                    </td>
                    <td className="text-muted">
                      {item.submissionStatus === "ACCEPTED"
                        ? t.status.delivery[item.deliveryStatus]
                        : "—"}
                    </td>
                    <td>{item.segments}</td>
                    <td>{item.charged ? formatCentavos(item.costCentavos) : "—"}</td>
                    <td className="text-muted">
                      {item.excludedReason
                        ? ((t.exportFiles.rejectionReasons as Record<string, string>)[item.excludedReason] ??
                          item.excludedReason)
                        : (item.errorCategory ?? "—")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
        </Card>

        <div className="min-w-0 space-y-5">
          <Card className="p-5">
            <h2 className="card-title">{t.campaignDetail.messageTitle}</h2>
            <p className="mt-2 whitespace-pre-wrap bg-subtle p-3 text-[13px] text-ink">
              {campaign.body}
            </p>
          </Card>

          <Card className="p-5">
            <h2 className="card-title">{t.campaignDetail.detailsTitle}</h2>
            <dl className="mt-2">
              <DetailRow label={t.campaignDetail.rowSender} value={campaign.senderValueSnapshot} />
              <DetailRow label={t.campaignDetail.rowRequested} value={requested} />
              <DetailRow
                label={t.campaignDetail.rowExcluded}
                value={
                  requested -
                  campaign.includedCount +
                  counts.excluded +
                  counts.cancelled
                }
              />
              <DetailRow label={t.status.ledger.RESERVE} value={formatCentavos(credits.reserved)} />
              <DetailRow label={t.status.ledger.RELEASE} value={formatCentavos(credits.released)} />
              <DetailRow label={t.credits.heldForSends} value={formatCentavos(credits.held)} />
              <DetailRow label={t.reports.charged} value={formatCentavos(counts.charged)} />
              <DetailRow label={t.status.ledger.REFUND} value={formatCentavos(credits.refunded)} />
              <DetailRow label={t.campaignDetail.rowIncluded} value={campaign.includedCount} />
              <DetailRow
                label={t.campaignDetail.rowSegmentsEach}
                value={campaign.segmentsPerMessage}
              />
              <DetailRow
                label={t.campaignDetail.rowPricePerSegment}
                value={formatCentavos(campaign.unitPriceCentavos)}
              />
              <DetailRow
                label={t.campaignDetail.rowMaxAuthorized}
                value={formatCentavos(campaign.maxAuthorizedCostCentavos)}
              />
              <DetailRow
                label={campaign.scheduledAt ? t.campaignDetail.rowScheduledFor : t.common.created}
                value={formatDateTime(campaign.scheduledAt ?? campaign.createdAt, locale)}
              />
              {campaign.finishedAt ? (
                <DetailRow label={t.campaignDetail.rowFinished} value={formatDateTime(campaign.finishedAt, locale)} />
              ) : null}
            </dl>
            <p className="mt-3 text-[12px] text-muted">
              {t.campaignDetail.timesNote}
            </p>
          </Card>
        </div>
      </div>
    </>
  );
}
