import type { Metadata } from "next";
import { and, eq } from "drizzle-orm";
import { db } from "@/server/db";
import { senderIdentities } from "@/server/db/schema";
import { requireOrgContext } from "@/server/auth/context";
import { getWallet } from "@/server/domain/wallet";
import { limitsFor, quotaUsage } from "@/server/domain/quota";
import { listTestRecipients } from "@/server/domain/test-send";
import { listGroups } from "@/server/domain/groups";
import { listTemplates } from "@/server/domain/templates";
import { getEffectiveConfig, promotionalSelfServiceEnabled } from "@/server/domain/app-config";
import { Card, Notice, PageHeader } from "@/components/ui";
import { notFound } from "next/navigation";
import { imports } from "@/server/db/schema";
import { loadDraft } from "@/server/domain/drafts";
import { isUuid } from "@/server/uuid";
import { SendWizard } from "./send-wizard";
import { compositionRules } from "@/server/providers/sms";
import { getDictionary } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getDictionary();
  return { title: t.send.title };
}
export const dynamic = "force-dynamic";

export default async function SendPage({
  searchParams,
}: {
  searchParams: Promise<{ groupId?: string; draftId?: string }>;
}) {
  const t = await getDictionary();

  const { groupId, draftId } = await searchParams;
  const ctx = await requireOrgContext();
  const orgId = ctx.org.organizationId;

  if (!ctx.can("campaign.send")) {
    return (
      <>
        <PageHeader title={t.send.title} description={t.send.subheading} />
        <Card className="max-w-2xl p-6">
          <Notice tone="warning" title={t.send.deniedTitle}>
            {t.send.deniedBody(t.roles.labels[ctx.org.role])}
          </Notice>
        </Card>
      </>
    );
  }

  const draft = draftId && isUuid(draftId) ? await loadDraft(orgId, ctx.user.id, draftId) : null;
  if (draftId && !draft) notFound();
  const importId = draft?.values.importId;
  const [upload] = importId ? await db.select().from(imports).where(and(
    eq(imports.id, importId), eq(imports.organizationId, orgId), eq(imports.createdBy, ctx.user.id),
  )) : [];
  const ready = upload?.status === "READY" && upload.expiresAt && upload.expiresAt > new Date();
  const initialCsv = ready ? {
    importId: upload.id, filename: upload.filename, columns: [], counts: {
      rawRows: upload.rawRowCount, eligible: upload.eligibleCount, blank: upload.blankCount,
      invalid: upload.invalidCount, duplicate: upload.duplicateCount, suppressed: upload.suppressedCount, overCeiling: 0,
    },
  } : null;

  // The settings in force, not the code defaults: the live estimate must use
  // the price the quote will use, and an admin can change it.
  const [config, promotionalAllowed] = await Promise.all([
    getEffectiveConfig(),
    promotionalSelfServiceEnabled(),
  ]);
  const [senders, savedTemplates, wallet, usage, testRecipients, groups] = await Promise.all([
    db
      .select({
        id: senderIdentities.id,
        value: senderIdentities.value,
        supportsInboundReplies: senderIdentities.supportsInboundReplies,
      })
      .from(senderIdentities)
      .where(
        and(eq(senderIdentities.organizationId, orgId), eq(senderIdentities.status, "APPROVED")),
      ),
    // The twenty most recently saved, one chip per template.
    listTemplates(orgId, 20),
    getWallet(orgId),
    quotaUsage(db, orgId, limitsFor(config)),
    listTestRecipients({ organizationId: orgId, userId: ctx.user.id }),
    listGroups(orgId),
  ]);

  return (
    <>
      <PageHeader title={t.send.title} description={t.send.subheading} />
      <SendWizard
        senders={senders}
        templates={savedTemplates.map((tpl) => ({ id: tpl.id, name: tpl.name, body: tpl.body }))}
        testRecipients={testRecipients}
        groups={groups.map((g) => ({ id: g.id, name: g.name, memberCount: g.memberCount }))}
        key={draft?.id ?? "new"}
        draft={draft}
        initialCsv={initialCsv}
        initialGroupId={draft?.values.groupId || groupId}
        promotionalAllowed={promotionalAllowed}
        limits={{
          maxUploadBytes: config.maxUploadBytes,
          ceiling: config.selfServiceCeiling,
          maxSegments: config.maxSegmentsPerMessage,
          composition: compositionRules(),
          maxScheduleDays: config.maxScheduleDays,
          unitPriceCentavos: config.unitPriceCentavos,
          dailyRemaining: usage.daily.remaining,
          availableCentavos: wallet.availableCentavos,
        }}
      />
    </>
  );
}
