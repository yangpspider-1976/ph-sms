import type { ReactNode } from "react";
import type { Locale } from "@/i18n/config";
import type { Dictionary } from "@/i18n/dictionaries";
import { formatFileSize } from "@/i18n/format";
import type { SenderDocumentKind } from "@/server/db/schema";
import type { SenderDocument } from "@/server/domain/sender-documents";
import { SENDER_DOCUMENT_KINDS, missingSenderDocuments } from "@/server/domain/sender-document-rules";

/**
 * One attached paper, opened in a tab of its own.
 *
 * A plain link: the router would fetch the file once before opening it, and
 * every opening is recorded.
 */
export function SenderDocumentLink({
  document,
  base,
  t,
}: {
  document: SenderDocument;
  base: string;
  t: Dictionary;
}) {
  return (
    <a
      href={`${base}/${document.id}`}
      target="_blank"
      rel="noopener"
      className="font-semibold text-brand-700 [overflow-wrap:anywhere] hover:underline"
    >
      {document.filename}
      <span className="sr-only"> {t.senderDocuments.opensNewTab}</span>
    </a>
  );
}

/**
 * What is attached to a sender ID application, one row per kind of paper.
 *
 * The business and the reviewer read the same list; the business passes its
 * buttons in. While the application waits, every kind is listed and what is
 * missing is named. Once it is decided, only what was attached is.
 */
export function SenderDocumentList({
  sender,
  documents,
  waiting,
  base,
  t,
  locale,
  addButton,
  removeButton,
}: {
  sender: string;
  documents: SenderDocument[];
  waiting: boolean;
  /** Where a file opens from, without its id. */
  base: string;
  t: Dictionary;
  locale: Locale;
  addButton?: (kind: SenderDocumentKind) => ReactNode;
  removeButton?: (document: SenderDocument) => ReactNode;
}) {
  const copy = t.senderDocuments;
  const missing = waiting ? missingSenderDocuments(documents) : [];
  const rows = SENDER_DOCUMENT_KINDS.map((kind) => ({
    kind,
    files: documents.filter((document) => document.kind === kind),
  })).filter(({ files }) => waiting || files.length > 0);

  return (
    <div role="group" aria-label={`${copy.title}: ${sender}`} className="text-[13px]">
      <p className="font-semibold text-ink">{copy.title}</p>
      {missing.length > 0 ? (
        <p className="mt-0.5 text-warning-fg">
          {copy.stillNeeded(missing.map((kind) => copy.kinds[kind]).join(", "))}
        </p>
      ) : null}
      <dl className="mt-2 divide-y divide-line border-y border-line">
        {rows.map(({ kind, files }) => (
          <div
            key={kind}
            className="grid items-baseline gap-x-6 gap-y-1.5 py-2.5 sm:grid-cols-[13rem_minmax(0,1fr)]"
          >
            <dt className="text-body">{copy.kinds[kind]}</dt>
            <dd className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
              {files.length === 0 ? (
                <span className="text-muted">
                  {kind === "GENERAL_INFORMATION_SHEET" ? copy.gisNotAttached : copy.notAttached}
                </span>
              ) : (
                <ul className="min-w-0 space-y-1.5">
                  {files.map((document) => (
                    <li key={document.id} className="flex flex-wrap items-baseline gap-x-3">
                      <SenderDocumentLink document={document} base={base} t={t} />
                      <span className="text-muted">
                        {formatFileSize(document.sizeBytes, locale)}
                      </span>
                      {removeButton?.(document)}
                    </li>
                  ))}
                </ul>
              )}
              {addButton?.(kind)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
