"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { analyzeMessage, validateMessageBody } from "@/server/domain/segments";
import { personalizationFields } from "@/server/domain/personalization";
import { normalizePhone, splitPastedNumbers } from "@/server/domain/phone";
import {
  confirmSendAction,
  createQuoteAction,
  saveDraftAction,
  previewCostAction,
  type QuoteView,
} from "@/server/actions/campaigns";
import {
  Button,
  Card,
  DetailRow,
  Field,
  Input,
  Notice,
  Pill,
  Select,
  Textarea,
  cx,
} from "@/components/ui";
import { TestSendPanel } from "./test-send-panel";
import type { TestRecipient } from "@/server/domain/test-send";
import { loadGroupRecipientsAction } from "@/server/actions/groups";
import { useLocale, useServerText, useT } from "@/i18n/client";
import { formatDateTime, platformWallTimeToDate } from "@/i18n/format";
import { previewSendUploadAction } from "@/server/actions/contacts";
import type { DraftRef, DraftValues } from "@/server/domain/drafts";
import type { ImportPreview } from "@/server/domain/contacts";
import type { ColumnChoice } from "@/server/domain/csv";
import { ColumnMatcher } from "../contacts/import-panel";
import { FileDrop } from "@/components/file-drop";
import type { Dictionary } from "@/i18n/dictionaries";
import type { Locale } from "@/i18n/config";
import {
  IconArrowRight,
  IconCalculator,
  IconCheck,
  IconDocument,
  IconInfo,
  IconX,
} from "@/components/icons";

type Sender = { id: string; value: string; supportsInboundReplies: boolean };
type Template = { id: string; name: string; body: string };

type Limits = {
  maxUploadBytes: number;
  ceiling: number;
  maxSegments: number;
  /** The provider's character rules, so the composer refuses what it cannot send. */
  composition: { supportsNonBmp: boolean; supportsUnicode: boolean; supportsEmoji: boolean };
  maxScheduleDays: number;
  unitPriceCentavos: number;
  dailyRemaining: number;
  availableCentavos: number;
};

function stepsFor(t: Dictionary): string[] {
  return [t.send.stepRecipients, t.send.stepMessage, t.send.stepReview];
}

const peso = (centavos: number) =>
  `₱${Math.floor(centavos / 100).toLocaleString("en-PH")}.${String(centavos % 100).padStart(2, "0")}`;

/**
 * Send wizard.
 *
 * Everything shown here is an estimate for the customer's benefit. The server
 * recomputes normalization, exclusions, segmentation and price when the quote
 * is issued, and the quote is what a send is bound to — these numbers never
 * authorize a charge on their own.
 */
export function SendWizard({
  senders,
  templates,
  limits,
  testRecipients,
  groups,
  initialGroupId,
  promotionalAllowed = false,
  draft,
  initialCsv,
}: {
  senders: Sender[];
  templates: Template[];
  limits: Limits;
  testRecipients: TestRecipient[];
  groups: Array<{ id: string; name: string; memberCount: number }>;
  initialGroupId?: string;
  draft: (DraftRef & { name: string; values: DraftValues }) | null;
  initialCsv: (Pick<ImportPreview, "importId" | "counts" | "columns"> & { filename: string }) | null;
  /** Whether an admin has allowed promotional messages through normal sending. */
  promotionalAllowed?: boolean;
}) {
  const t = useT();
  const { locale } = useLocale();
  const localizeServerText = useServerText();

  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<"manual" | "csv" | "group">(
    draft?.values.mode ?? (initialGroupId ? "group" : "manual"),
  );
  const [groupId, setGroupId] = useState(initialGroupId ?? "");
  const [groupRows, setGroupRows] = useState<string[]>([]);
  const [groupLabel, setGroupLabel] = useState<string | null>(null);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [groupLoading, setGroupLoading] = useState(false);
  const [pasted, setPasted] = useState(draft?.values.pasted ?? "");
  const [fileName, setFileName] = useState<string | null>(initialCsv?.filename ?? null);
  const [csv, setCsv] = useState<(Pick<ImportPreview, "importId" | "counts" | "columns"> & Partial<Pick<ImportPreview, "sample" | "columnMapping">>) | null>(initialCsv);
  const [columns, setColumns] = useState<ColumnChoice[] | null>(null);
  const fileRef = useRef<File | undefined>(undefined);
  const uploadVersion = useRef(0);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [senderId, setSenderId] = useState(draft?.values.senderId ?? senders[0]?.id ?? "");
  const [body, setBody] = useState(draft?.values.body ?? "");
  const [purpose, setPurpose] = useState<"INFORMATIONAL" | "PROMOTIONAL">(draft?.values.purpose ?? "INFORMATIONAL");
  const [timing, setTiming] = useState<"now" | "later">(draft?.values.timing ?? "now");
  const [scheduledAt, setScheduledAt] = useState(draft?.values.scheduledAt ?? "");
  const [authorized, setAuthorized] = useState(false);
  const [campaignName, setCampaignName] = useState(draft?.name ?? "");
  const [ref, setRef] = useState<DraftRef | undefined>(draft ? { id: draft.id, version: draft.version } : undefined);
  const newDraftId = useRef<string | null>(null);
  const [draftMessage, setDraftMessage] = useState("");
  const groupRequest = useRef(0);
  useEffect(() => {
    if (initialGroupId) loadGroup(initialGroupId);
  }, [initialGroupId]);
  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [error, setError] = useState<{ message: string; code: string; supportRef: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  /**
   * Generated once per review and reused for every confirm attempt, so a
   * double-click or a retry after a dropped response lands on the same campaign
   * instead of sending twice.
   */
  const [idempotencyKey, setIdempotencyKey] = useState("");

  const quoteRevision = useRef(0);
  // A change after review requires a new offer, so confirmation never sends stale text.
  useEffect(() => {
    quoteRevision.current++;
    setQuote(null);
    setStep((current) => current === 2 ? 1 : current);
  }, [body, senderId, purpose, timing, scheduledAt, pasted, csv, groupRows, mode]);

  const rawEntries = useMemo(() =>
    mode === "manual"
      ? splitPastedNumbers(pasted)
      : mode === "csv"
        ? []
        : groupRows, [pasted, mode, groupRows]);

  /** Client-side preview of the same rules the server enforces. */
  const recipients = useMemo(() => {
    const seen = new Set<string>();
    let invalid = 0;
    let duplicate = 0;
    for (const entry of rawEntries) {
      const result = normalizePhone(entry);
      if (!result.ok) {
        invalid += 1;
        continue;
      }
      if (seen.has(result.normalized)) {
        duplicate += 1;
        continue;
      }
      seen.add(result.normalized);
    }
    if (mode === "csv" && csv) {
      const c = csv.counts;
      return { unique: c.eligible + c.suppressed, invalid: c.invalid + c.blank, duplicate: c.duplicate, raw: c.rawRows };
    }
    return { unique: seen.size, invalid, duplicate, raw: rawEntries.length };
  }, [rawEntries, mode, csv]);

  const info = analyzeMessage(body);
  const personalized = personalizationFields(body).length > 0;
  const sender = senders.find((s) => s.id === senderId);
  const bodyCheck = validateMessageBody(body || " ", {
    maxSegments: limits.maxSegments,
    ...limits.composition,
    allowVariables: true,
  });

  const includedCount = Math.min(mode === "csv" && csv ? csv.counts.eligible : recipients.unique, limits.ceiling);
  const overCeiling = Math.max(recipients.unique - limits.ceiling, 0);
  const [estimate, setEstimate] = useState<Awaited<ReturnType<typeof previewCostAction>>>(null);
  const importId = mode === "csv" ? csv?.importId : undefined;
  useEffect(() => {
    setEstimate(null);
    if (step !== 1 || !senderId || !body.trim() || (!rawEntries.length && !importId)) return;
    let active = true;
    const timer = setTimeout(() => {
      void previewCostAction({ senderIdentityId: senderId, purpose, body, recipients: rawEntries, importId })
        .then(value => { if (active) setEstimate(value); }).catch(() => { if (active) setEstimate(null); });
    }, 450);
    return () => { active = false; clearTimeout(timer); };
  }, [step, senderId, purpose, body, rawEntries, importId]);
  const quotedCost = step === 2 && quote ? {
    recipients: quote.recipientCount, segments: quote.segmentTotal, cost: quote.totalCentavos,
    encoding: quote.encoding, suppressed: quote.exclusions.suppressed,
  } : estimate;

  const recipientsReady = includedCount > 0 && !(mode === "csv" && (reading || columns));
  const messageReady = body.trim().length > 0 && bodyCheck.ok && Boolean(senderId);
  // The field is labelled Asia/Manila, so the value is read as Manila time
  // whatever the computer's own clock is set to.
  const scheduledFor = timing === "later" ? platformWallTimeToDate(scheduledAt) : null;
  // "Schedule for later" with no time must not quietly become "send now".
  const scheduleReady = timing === "now" || scheduledFor !== null;

  /** Asks the server to price the send. The result, not the preview, is binding. */
  function loadGroup(nextGroupId: string) {
    const request = ++groupRequest.current;
    setGroupId(nextGroupId);
    setGroupError(null);
    setGroupLabel(null);
    setGroupRows([]);
    if (!nextGroupId) { setGroupLoading(false); return; }

    setGroupLoading(true);
    void loadGroupRecipientsAction(nextGroupId)
      .then((outcome) => {
        if (request !== groupRequest.current) return;
        if (outcome.ok) {
          setGroupRows(outcome.numbers);
          setGroupLabel(outcome.name);
        } else {
          setGroupError(outcome.message);
        }
      })
      .catch(() => { if (request === groupRequest.current) setGroupError(t.contactsExtra.uploadFailed); })
      .finally(() => { if (request === groupRequest.current) setGroupLoading(false); });
  }

  function saveDraft() {
    setDraftMessage("");
    const name = campaignName.trim() || defaultCampaignName(t, locale);
    startTransition(async () => {
      newDraftId.current ??= crypto.randomUUID();
      const result = await saveDraftAction({ ref: ref ?? { id: newDraftId.current, version: 0 }, name,
        values: { mode, pasted: mode === "manual" ? pasted : "", groupId: mode === "group" ? groupId : "",
          importId: mode === "csv" ? csv?.importId ?? null : null, senderId, body, purpose, timing, scheduledAt } });
      if (result.ok) {
        setRef({ id: result.id, version: result.version });
        setCampaignName(name);
        setDraftMessage(t.serverText.saved);
      } else setDraftMessage(localizeServerText(result.message));
    });
  }

  function requestQuote() {
    if (!scheduleReady) return;
    const revision = ++quoteRevision.current;
    setError(null);
    startTransition(async () => {
      const result = await createQuoteAction({
        senderIdentityId: senderId,
        body,
        purpose,
        recipients: rawEntries,
        importId: mode === "csv" ? csv?.importId : undefined,
        scheduledAt: scheduledFor ? scheduledFor.toISOString() : null,
      });
      if (revision !== quoteRevision.current) return;
      if (!result.ok) {
        setError({ message: result.error, code: result.code, supportRef: result.supportRef });
        return;
      }
      setQuote(result.quote);
      setIdempotencyKey(crypto.randomUUID());
      setStep(2);
    });
  }

  function confirmSend() {
    if (!quote || !authorized) return;
    setError(null);
    startTransition(async () => {
      const result = await confirmSendAction({
        quoteId: quote.quoteId,
        authorized,
        draft: ref,
        name: campaignName.trim() || defaultCampaignName(t, locale),
        idempotencyKey,
      });
      if (!result.ok) {
        setError({ message: result.error, code: result.code, supportRef: result.supportRef });
        // A stale or spent quote has to be re-priced before trying again.
        if (result.code === "QUOTE_INVALID") { setQuote(null); setStep(1); }
        return;
      }
      router.push(`/app/campaigns/${result.campaignId}`);
    });
  }

  async function handleFile(file: File | undefined, mapping = new FormData()) {
    const version = ++uploadVersion.current;
    fileRef.current = file;
    setCsv(null);
    setColumns(null);
    setFileError(null);
    setFileName(null);
    setReading(false);
    if (!file) return;
    if (file.size > limits.maxUploadBytes) {
      setFileError(t.contactsExtra.fileTooLarge(Math.round(limits.maxUploadBytes / 1024 / 1024)));
      return;
    }
    mapping.set("file", file);
    setReading(true);
    try {
      const result = await previewSendUploadAction(mapping);
      if (version !== uploadVersion.current) return;
      if (!result.ok) {
        setColumns(result.columns ?? null);
        setFileError(localizeServerText(result.message));
        return;
      }
      setCsv(result.preview);
      setFileName(file.name);
    } catch {
      if (version === uploadVersion.current) setFileError(t.contactsExtra.uploadFailed);
    } finally {
      if (version === uploadVersion.current) setReading(false);
    }
  }

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)]">
      <div className="xl:col-span-2">
        <Stepper step={step} labels={stepsFor(t)} />
      </div>

      <div className="min-w-0 space-y-5">
        {step === 0 ? (
          <Card className="p-5">
            <h2 className="text-[17px] font-bold text-ink">{t.send.recipientsHeading}</h2>
            <p className="mt-0.5 text-[13px] text-muted">
              {t.send.recipientsSubheading}
            </p>

            {/* role="tab" requires a tablist parent; without it the grouping is
                not conveyed and axe flags it as a critical failure. */}
            <div
              role="tablist"
              aria-label={t.send.tablistLabel}
              className="mt-4 flex gap-1 border-b border-line"
            >
              <Tab active={mode === "manual"} onClick={() => setMode("manual")}>
                {t.send.tabManual}
              </Tab>
              <Tab active={mode === "csv"} onClick={() => setMode("csv")}>
                {t.send.tabCsv}
              </Tab>
              <Tab active={mode === "group"} onClick={() => setMode("group")}>
                {t.send.tabGroup}
              </Tab>
            </div>

            {mode === "manual" ? (
              <div className="mt-4">
                <Field
                  label={t.send.numbersLabel}
                  htmlFor="numbers"
                  hint={t.send.numbersHint}
                >
                  <Textarea
                    id="numbers"
                    rows={6}
                    value={pasted}
                    onChange={(e) => setPasted(e.target.value)}
                    placeholder={"09171234567\n09181234567"}
                  />
                </Field>
              </div>
            ) : mode === "csv" ? (
              <div className="mt-4">
                {/* The wizard reads the file itself and lists the result below,
                    so the box does not hold on to it. */}
                <FileDrop
                  id="csv"
                  accept=".csv,text/csv"
                  layout="stack"
                  title={t.send.dropCsv}
                  keepSelection={false}
                  onFile={handleFile}
                />

                {reading ? <p role="status">{t.contacts.importPanel.reading}</p> : null}
                {columns ? (
                  <form onSubmit={(event) => {
                    event.preventDefault();
                    void handleFile(fileRef.current, new FormData(event.currentTarget));
                  }}>
                    <ColumnMatcher columns={columns} error={fileError} />
                    <Button type="submit">{t.contacts.importPanel.previewWithColumns}</Button>
                  </form>
                ) : csv && fileRef.current ? (
                  <button type="button" onClick={() => setColumns(csv.columns)} className="text-brand-700 underline">
                    {t.contacts.importPanel.changeMatching}
                  </button>
                ) : null}
                <a
                  href="/app/exports?kind=template"
                  className="mt-2 flex items-center gap-2 py-1 text-[13px] font-semibold text-brand-600 hover:underline"
                >
                  <IconDocument size={15} /> {t.send.downloadTemplate}
                  <span className="font-normal text-muted">
                    {t.send.templateHint}
                  </span>
                </a>

                {fileError && !columns ? (
                  <div className="mt-3">
                    <Notice tone="danger" title={t.send.fileUnreadable}>
                      {fileError}
                    </Notice>
                  </div>
                ) : null}

                {csv?.columnMapping && <p className="mt-2 text-sm">{csv.columnMapping.filter(c => c.used).map(c => `${c.header} → ${localizeServerText(c.field)}`).join(" · ")}</p>}
                {csv?.sample && <p className="text-sm">{csv.sample.filter(r => r.status === "ELIGIBLE" && r.masked).slice(0, 5).map(r => r.masked).join(", ")}</p>}
                {fileName ? (
                  <div className="mt-3 flex flex-wrap items-center gap-3 border border-line px-3 py-2.5">
                    <span className="flex h-8 w-8 items-center justify-center rounded-full bg-neutral-bg text-neutral-fg">
                      <IconDocument size={16} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-semibold text-ink">
                        {fileName}
                      </span>
                      <span className="block text-[12px] text-muted">
                        {t.send.rowsReadPreview(recipients.raw)}
                      </span>
                    </span>
                    <span className="flex flex-wrap gap-2">
                      <Pill tone="success">
                        <IconCheck size={12} /> {t.send.validCount(includedCount)}
                      </Pill>
                      {recipients.duplicate > 0 ? (
                        <Pill tone="neutral">
                          {t.send.duplicatesRemoved(recipients.duplicate)}
                        </Pill>
                      ) : null}
                      {recipients.invalid > 0 ? (
                        <Pill tone="warning">
                          {t.send.invalidCount(recipients.invalid)}
                        </Pill>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void handleFile(undefined);
                      }}
                      aria-label={t.send.removeFile}
                      className="text-muted hover:text-ink"
                    >
                      <IconX size={15} />
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {mode === "group" ? (
              <div className="mt-4">
                {groups.length === 0 ? (
                  <Notice tone="info" title={t.send.noGroupsTitle}>
                    {t.send.noGroupsBodyBefore}{" "}
                    <Link href="/app/contacts/groups" className="font-semibold underline">
                      {t.send.noGroupsCreate}
                    </Link>{" "}
                    {t.send.noGroupsBodyAfter}
                  </Notice>
                ) : (
                  <>
                    <Field
                      label={t.send.groupLabel}
                      htmlFor="group"
                      hint={t.send.groupHint}
                    >
                      <Select
                        id="group"
                        value={groupId}
                        onChange={(e) => loadGroup(e.target.value)}
                        disabled={groupLoading}
                      >
                        <option value="">{t.send.chooseGroup}</option>
                        {groups.map((group) => (
                          <option key={group.id} value={group.id}>
                            {t.send.groupOption(group.name, group.memberCount)}
                          </option>
                        ))}
                      </Select>
                    </Field>

                    {groupLoading ? (
                      <p className="mt-3 text-[13px] text-muted">{t.send.loadingGroup}</p>
                    ) : null}

                    {groupError ? (
                      <div className="mt-3">
                        <Notice tone="warning" title={t.send.groupNotUsed}>
                          {localizeServerText(groupError)}
                        </Notice>
                      </div>
                    ) : null}

                    {groupLabel && !groupError ? (
                      <p className="mt-3 text-[13px] text-muted">
                        {t.send.groupLoaded(groupRows.length, groupLabel)}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}

            {recipients.raw > 0 ? <RecipientSummary recipients={recipients} overCeiling={overCeiling} ceiling={limits.ceiling} /> : null}
          </Card>
        ) : null}

        {step >= 1 ? (
          <Card className="p-5">
            <h2 className="text-[17px] font-bold text-ink">{t.send.messageHeading}</h2>
            <p className="mt-0.5 text-[13px] text-muted">
              {t.send.messageSubheading}
            </p>

            {/* Promotions go through the bulk quote unless an admin has allowed
                them here; the server refuses them either way when it has not. */}
            {promotionalAllowed ? (
              <div className="mt-4 max-w-lg">
                <Field label={t.bulk.purpose} htmlFor="purpose">
                  <Select id="purpose" value={purpose} onChange={(event) => setPurpose(event.target.value as typeof purpose)}>
                    <option value="INFORMATIONAL">{t.bulk.purposeInformational}</option>
                    <option value="PROMOTIONAL">{t.bulk.purposePromotional}</option>
                  </Select>
                </Field>
                {purpose === "PROMOTIONAL" ? <p className="mt-2 text-[12.5px] text-muted">{t.personalization.promotionalHint}</p> : null}
              </div>
            ) : (
              <p className="mt-4 text-[12.5px] text-muted">
                {t.personalization.promotionalViaBulk}{" "}
                <Link href="/bulk" className="font-semibold text-brand-600 hover:underline">
                  {t.home.requestBulkQuote}
                </Link>
              </p>
            )}

            <div className="mt-4 grid gap-4 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)]">
              <Field
                label={t.send.senderIdLabel}
                htmlFor="sender"
                hint={
                  sender && !sender.supportsInboundReplies
                    ? t.send.senderNoReplies
                    : undefined
                }
              >
                <Select id="sender" value={senderId} onChange={(e) => setSenderId(e.target.value)}>
                  {senders.length === 0 ? <option value="">{t.send.noApprovedSender}</option> : null}
                  {senders.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.value}
                    </option>
                  ))}
                </Select>
              </Field>

              <div>
                <div className="flex items-end justify-between">
                  <label className="field-label" htmlFor="body">
                    {t.send.messageLabel}
                  </label>
                  <span className="mb-1.5 text-[12.5px] text-muted">
                    {info.units}/{info.segments > 1 ? info.concatenatedLimit : info.singleLimit}
                  </span>
                </div>
                <Textarea
                  id="body"
                  rows={3}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={t.send.bodyPlaceholder}
                />
                <p className="mt-2 text-[12.5px] text-muted">{t.personalization.hint}</p>
                {templates.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {templates.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setBody(t.body)}
                        className="rounded-full border border-line px-2.5 py-1 text-[12px] font-medium text-body hover:border-brand-200 hover:bg-brand-50"
                      >
                        {t.name}
                      </button>
                    ))}
                  </div>
                ) : null}
                {body.trim() && !bodyCheck.ok ? (
                  <p className="mt-2 text-[12.5px] font-medium text-danger-fg">
                    {localizeServerText(bodyCheck.message)}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="mt-4 grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,240px)]">
              <div>
                <span className="field-label">{t.send.sendTime}</span>
                <div className="flex flex-wrap gap-5 pt-1">
                  <Radio checked={timing === "now"} onChange={() => setTiming("now")} label={t.send.sendNow} />
                  <Radio
                    checked={timing === "later"}
                    onChange={() => setTiming("later")}
                    label={t.send.scheduleLater}
                  />
                </div>
                {timing === "later" ? (
                  <div className="mt-3 max-w-xs">
                    <Input
                      type="datetime-local"
                      value={scheduledAt}
                      onChange={(e) => setScheduledAt(e.target.value)}
                      aria-label={t.send.scheduledAtLabel}
                    />
                    <p className="mt-1.5 text-[12.5px] text-muted">
                      {t.send.scheduleHint(limits.maxScheduleDays)}
                    </p>
                    <ManilaClock />
                  </div>
                ) : null}
              </div>

              <Field label={t.send.timezoneLabel} htmlFor="tz">
                <Select id="tz" defaultValue="Asia/Manila" disabled>
                  <option value="Asia/Manila">{t.send.timezoneValue}</option>
                </Select>
              </Field>
            </div>

            <div className="mt-5">
              <TestSendPanel
                recipients={testRecipients}
                senderIdentityId={senderId}
                body={body}
                unitPriceCentavos={limits.unitPriceCentavos}
                segments={info.segments}
                disabledReason={
                  !senderId
                    ? t.send.testChooseSender
                    : !messageReady
                      ? t.send.testWriteMessage
                      : null
                }
              />
            </div>
          </Card>
        ) : null}

        <Card className="p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <label className="flex max-w-md items-start gap-2.5">
              <input
                type="checkbox"
                checked={authorized}
                onChange={(e) => setAuthorized(e.target.checked)}
                className="mt-px shrink-0"
              />
              <span>
                <span className="block text-[13.5px] font-semibold text-ink">
                  {t.send.authorizedLabel}
                </span>
                <span className="block text-[12.5px] text-muted">
                  {t.send.authorizedHint}
                </span>
              </span>
            </label>

            <div className="flex items-center gap-5">
              <Link href="/bulk" className="text-[13px] text-muted hover:text-brand-700">
                {t.send.largerCampaign}
                <span className="block font-semibold text-brand-600">{t.send.requestQuote}</span>
              </Link>
              {step === 0 ? (
                <Button disabled={!recipientsReady} onClick={() => setStep(1)}>
                  {t.send.continueToMessage} <IconArrowRight size={16} />
                </Button>
              ) : (
                <Button
                  disabled={
                    !recipientsReady || !messageReady || !authorized || !scheduleReady || pending
                  }
                  onClick={requestQuote}
                >
                  {pending ? t.send.pricing : quote ? t.send.reprice : t.send.reviewMessage}
                  <IconArrowRight size={16} />
                </Button>
              )}
            </div>
          </div>

          <Button variant="ghost" onClick={saveDraft} disabled={pending || reading}>{t.send.saveDraft}</Button>
          {draftMessage ? <p role="status">{draftMessage}</p> : null}
          {error ? (
            <div className="mt-5">
              <Notice tone="danger" title={t.send.notAccepted} support={t.components.supportReference(error.supportRef)}>
                {localizeServerText(error.message)}
              </Notice>
            </div>
          ) : null}
        </Card>

        {step === 2 && quote ? (
          <ReviewPanel
            quote={quote}
            name={campaignName}
            onNameChange={setCampaignName}
            onConfirm={confirmSend}
            authorized={authorized}
            pending={pending}
            defaultName={defaultCampaignName(t, locale)}
          />
        ) : null}
      </div>

      <div className="min-w-0 space-y-4">
        <Card className="p-5">
          <h2 className="text-[15px] font-bold text-ink">{t.send.previewHeading}</h2>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {t.send.previewSubheading}
          </p>
          <div className="mt-4 flex justify-center">
            <PhoneFrame sender={sender?.value ?? "SENDER"} body={body} counter={`${info.units}/${info.singleLimit}`} />
          </div>
        </Card>

        <Card className="flex items-start gap-3.5 p-5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-700">
            <IconCalculator size={20} />
          </span>
          <div className="min-w-0">
            <p className="text-[14px] font-bold text-ink">{t.send.estimatedCost}</p>
            <p className="mt-0.5 text-[12.5px] text-muted">{t.send.finalCostNote}</p>
            <p className="mt-0.5 text-[12.5px] text-muted">{t.send.basedOnSegments}</p>
            {personalized ? <p className="mt-2 text-[12.5px] text-muted">{t.personalization.costHint}</p> : null}
            {quotedCost ? (
              <p className="mt-2 text-[15px] font-extrabold text-ink">
                {peso(quotedCost.cost)}
                <span className="ml-1 text-[12px] font-medium text-muted">
                  {t.send.rowRecipients} {quotedCost.recipients} · {t.common.segments(quotedCost.segments)} · {quotedCost.encoding}
                </span>
              </p>
            ) : null}
            {quotedCost && quotedCost.cost > limits.availableCentavos ? (
              <p className="mt-2 text-[12.5px] font-semibold text-danger-fg">
                {t.send.overAvailable(peso(limits.availableCentavos))}
              </p>
            ) : null}
          </div>
        </Card>
      </div>
    </div>
  );
}

/**
 * The time in Manila now, beside the schedule field. The field takes Manila
 * time whatever the computer's own zone, and someone in Seoul otherwise has to
 * work out the difference. Set after mounting and every 15 seconds, so the
 * server's render and the browser's never disagree about the minute.
 */
function ManilaClock() {
  const t = useT();
  const { locale } = useLocale();
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);

  if (!now) return null;
  return (
    <p className="mt-1 text-[12.5px] text-muted" aria-live="off">
      {t.send.manilaNow(formatDateTime(now, locale))}
    </p>
  );
}

/** The name a send gets when the sender leaves the field empty. */
function defaultCampaignName(t: Dictionary, locale: Locale): string {
  return t.send.defaultCampaignName(formatDateTime(new Date(), locale));
}

/**
 * The binding offer. Everything shown here came from the server and is tied to
 * one quote id; confirming sends exactly this and nothing else.
 */
function ReviewPanel({
  quote,
  name,
  onNameChange,
  onConfirm,
  pending,
  authorized,
  defaultName,
}: {
  quote: QuoteView;
  name: string;
  onNameChange: (value: string) => void;
  onConfirm: () => void;
  pending: boolean;
  authorized: boolean;
  defaultName: string;
}) {
  const t = useT();
  const localizeServerText = useServerText();
  const { locale } = useLocale();
  const expires = new Date(quote.expiresAt);
  const manila = (iso: string) => formatDateTime(iso, locale);

  return (
    <Card className="p-5">
      <h2 className="text-[17px] font-bold text-ink">{t.send.reviewHeading}</h2>
      <p className="mt-0.5 text-[13px] text-muted">
        {t.send.quoteFixedUntil(manila(quote.expiresAt))}
      </p>

      <div className="mt-4 max-w-sm">
        <Field label={t.send.campaignName} htmlFor="campaign-name" hint={t.send.campaignNameHint}>
          <Input
            id="campaign-name"
            value={name}
            placeholder={defaultName}
            onChange={(e) => onNameChange(e.target.value)}
          />
        </Field>
      </div>

      <dl className="mt-4">
        <DetailRow label={t.send.rowSender} value={quote.senderValue} />
        <DetailRow label={t.send.rowRecipients} value={quote.recipientCount} />
        <DetailRow
          label={t.send.rowEncoding}
          value={quote.personalized ? t.personalization.maxSegments(quote.segmentsPerMessage) : t.send.encodingValue(
            quote.encoding === "GSM7" ? "GSM-7" : t.common.unicode,
            quote.segmentsPerMessage,
          )}
        />
        <DetailRow label={t.send.rowSegmentsBilled} value={quote.segmentTotal} />
        <DetailRow label={t.send.rowPricePerSegment} value={quote.unitPriceLabel} />
        <DetailRow
          label={t.send.rowMaxCost}
          value={<span className="text-[15px]">{quote.totalLabel}</span>}
        />
        <DetailRow label={t.send.rowAvailableCredit} value={quote.availableLabel} />
        <DetailRow
          label={t.send.rowWhen}
          value={
            quote.scheduledAt
              ? t.send.scheduledFor(manila(quote.scheduledAt))
              : `${t.send.immediately} · ${t.send.manilaNow(manila(quote.reviewedAt))}`
          }
        />
      </dl>

      {quote.exclusions.invalid + quote.exclusions.duplicate + quote.exclusions.suppressed > 0 ? (
        <p className="mt-3 text-[12.5px] text-muted">
          {t.send.excludedBeforePricing(
            quote.exclusions.invalid,
            quote.exclusions.duplicate,
            quote.exclusions.suppressed,
          )}
        </p>
      ) : null}

      <div className="mt-4 bg-subtle p-3">
        <p className="text-[12.5px] font-semibold text-ink">{t.send.sampleRecipients}</p>
        <p className="mt-1 text-[12.5px] text-muted">
          {quote.sampleMasked.join(", ")}
          {quote.recipientCount > quote.sampleMasked.length
            ? t.send.andMore(quote.recipientCount - quote.sampleMasked.length)
            : ""}
        </p>
      </div>

      {quote.personalized ? (
        <div className="mt-4 space-y-3">
          <h3 className="text-[13px] font-semibold text-ink">{t.personalization.samples}</h3>
          {quote.sampleMessages.map((message) => (
            <div key={message.numberMasked} className="border border-line p-3">
              <p className="text-[12px] text-muted">
                {message.longest ? (
                  <span className="mr-1.5 font-semibold text-ink">{t.personalization.longest} ·</span>
                ) : null}
                {message.numberMasked} · {t.send.encodingValue(message.encoding === "GSM7" ? "GSM-7" : t.common.unicode, message.segments)}
              </p>
              <p className="mt-1 whitespace-pre-wrap break-words text-[13px]">{message.body}</p>
            </div>
          ))}
        </div>
      ) : null}

      {/* Only offered when the sender can actually receive a reply. */}
      {quote.senderAcceptsReplies ? null : (
        <p className="mt-3 text-[12.5px] text-muted">
          {t.send.noRepliesNote}
        </p>
      )}

      {/* Said before confirming, not discovered afterwards on the campaign page. */}
      {quote.requiresApproval ? (
        <div className="mt-4">
          <Notice tone="warning" title={t.send.approvalNeededTitle}>
            {t.send.approvalNeededBody}
            {quote.approvalReason ? (
              <span className="mt-1 block">{localizeServerText(quote.approvalReason)}</span>
            ) : null}
          </Notice>
        </div>
      ) : null}

      {quote.sufficientFunds ? null : (
        <div className="mt-4">
          <Notice tone="danger" title={t.send.notEnoughCredit}>
            {t.send.notEnoughCreditBody(quote.totalLabel, quote.availableLabel)}
          </Notice>
        </div>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button onClick={onConfirm} disabled={pending || !authorized || !quote.sufficientFunds}>
          {pending
            ? t.send.submitting
            : quote.scheduledAt
              ? t.send.scheduleN(quote.recipientCount)
              : t.send.sendN(quote.recipientCount)}
        </Button>
        <p className="text-[12.5px] text-muted">
          {t.send.cannotRecall}
        </p>
      </div>

      {expires.getTime() < Date.now() ? (
        <div className="mt-4">
          <Notice tone="warning" title={t.send.quoteExpired}>
            {t.send.quoteExpiredBody}
          </Notice>
        </div>
      ) : null}
    </Card>
  );
}

/**
 * The steps as section tabs (DESIGN.md, "Wizard steps"): the current step is
 * filled, a finished one tinted, a later one plain. They show where you are;
 * the wizard's own buttons move between them.
 */
function Stepper({ step, labels }: { step: number; labels: string[] }) {
  return (
    <ol className="mb-1 flex">
      {labels.map((label, index) => (
        <li
          key={label}
          aria-current={index === step ? "step" : undefined}
          className={cx(
            "-ml-px flex h-12.5 min-w-0 flex-1 items-center justify-center gap-2 border px-2 text-center text-[13px] leading-tight first:ml-0 sm:text-[15px]",
            index === step
              ? "relative border-brand-600 bg-brand-600 font-bold text-white"
              : index < step
                ? "border-line bg-brand-50 text-brand-700"
                : "border-line bg-white text-muted",
          )}
        >
          <span className="tabular-nums">{index + 1}</span>
          <span className="min-w-0">{label}</span>
        </li>
      ))}
    </ol>
  );
}

function Tab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-selected={active}
      role="tab"
      className={cx(
        "-mb-px border-b-2 px-4 py-2.5 text-[14px] transition-colors",
        active
          ? "border-brand-600 font-bold text-brand-700"
          : "border-transparent text-muted hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function Radio({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
}) {
  return (
    <label className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
      <input type="radio" checked={checked} onChange={onChange} />
      {label}
    </label>
  );
}

function RecipientSummary({
  recipients,
  overCeiling,
  ceiling,
}: {
  recipients: { unique: number; invalid: number; duplicate: number; raw: number };
  overCeiling: number;
  ceiling: number;
}) {
  const t = useT();
  return (
    <div className="mt-4 border border-line bg-subtle p-4">
      <p className="text-[13px] font-bold text-ink">{t.send.previewTitle}</p>
      <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1.5 sm:grid-cols-4">
        <Count label={t.send.countRowsEntered} value={recipients.raw} />
        <Count label={t.send.countUniqueValid} value={recipients.unique} />
        <Count label={t.send.countDuplicates} value={recipients.duplicate} />
        <Count label={t.send.countInvalid} value={recipients.invalid} />
      </dl>
      <p className="mt-3 flex items-start gap-2 text-[12.5px] text-muted">
        <IconInfo size={14} className="mt-px shrink-0" />
        {t.send.formatOnlyNote}
      </p>
      {overCeiling > 0 ? (
        <div className="mt-3">
          <Notice tone="warning" title={t.send.aboveCeiling(ceiling)}>
            {t.send.aboveCeilingBody(overCeiling)}
          </Notice>
        </div>
      ) : null}
    </div>
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt className="text-[12px] text-muted">{label}</dt>
      <dd className="text-[15px] font-bold text-ink">{value}</dd>
    </div>
  );
}

function PhoneFrame({
  sender,
  body,
  counter,
}: {
  sender: string;
  body: string;
  counter: string;
}) {
  const t = useT();
  return (
    <div className="w-[228px]">
      <div className="rounded-[26px] border-[6px] border-navy-900 bg-white p-3">
        <div className="flex items-center justify-between px-1 pb-2 text-[10.5px] font-semibold text-ink">
          <span>9:41</span>
          <span className="flex items-center gap-1 text-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-current" />
            <span className="h-2 w-3.5 rounded-[2px] border border-current" />
          </span>
        </div>

        <div className="border-b border-line pb-2 text-center">
          <span className="mx-auto mb-1 flex h-7 w-7 items-center justify-center rounded-full bg-neutral-bg text-muted">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="12" cy="8" r="4" />
              <path d="M4 21c0-4 3.6-7 8-7s8 3 8 7Z" />
            </svg>
          </span>
          <span className="block text-[11.5px] font-bold text-ink">{sender}</span>
          <span className="mt-1 block text-[10px] text-muted">{t.send.phoneTextMessage}</span>
        </div>

        <div className="py-3">
          <div className="min-h-[54px] rounded-[14px] bg-navy-50 px-3 py-2.5 text-[12.5px] leading-snug text-ink">
            {body.trim() || (
              <span className="text-muted">{t.send.phonePlaceholder}</span>
            )}
          </div>
          <p className="mt-1.5 text-right text-[11px] text-muted">{counter}</p>
        </div>

        <div className="flex items-center gap-2 rounded-full border border-line px-3 py-1.5">
          <span className="text-[16px] leading-none text-muted">+</span>
          <span className="flex-1 text-[11.5px] text-muted">{t.send.phoneTextMessage}</span>
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-brand-600 text-white">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </span>
        </div>
      </div>
    </div>
  );
}
