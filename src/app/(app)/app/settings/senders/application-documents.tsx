"use client";

import { useState, useTransition } from "react";
import { removeSenderDocumentAction } from "@/server/actions/senders";
import type { SenderDocumentKind } from "@/server/db/schema";
import type { SenderDocument } from "@/server/domain/sender-documents";
import { SENDER_DOCUMENT_ACCEPT } from "@/server/domain/sender-document-rules";
import { SenderDocumentList } from "@/components/sender-document-list";
import { Notice } from "@/components/ui";
import { useLocale, useServerText, useT } from "@/i18n/client";
import { RefusedFiles, useAttachFiles, type RefusedFile } from "./use-attach-files";

/**
 * The papers on one of the business's applications: what is there, what is
 * missing, and, until it is decided, adding and removing them.
 */
export function ApplicationDocuments({
  senderId,
  sender,
  documents,
  waiting,
  maxUploadBytes,
}: {
  senderId: string;
  sender: string;
  documents: SenderDocument[];
  waiting: boolean;
  maxUploadBytes: number;
}) {
  const t = useT();
  const { locale } = useLocale();
  const localizeServerText = useServerText();
  const { attach } = useAttachFiles(maxUploadBytes);

  const [pending, startTransition] = useTransition();
  const [progress, setProgress] = useState("");
  const [refused, setRefused] = useState<RefusedFile[]>([]);
  const [notRemoved, setNotRemoved] = useState<string | null>(null);

  function add(kind: SenderDocumentKind, files: File[]) {
    const showProgress = (n: number) =>
      setProgress(t.senderDocuments.attaching(n, files.length));
    // Outside the transition, which would hold the first one back until the end.
    showProgress(1);
    startTransition(async () => {
      const chosen = files.map((file) => ({ kind, file }));
      const outcome = await attach(senderId, chosen, showProgress);
      setNotRemoved(null);
      setRefused(outcome);
    });
  }

  function remove(documentId: string) {
    setProgress(t.senderDocuments.removing);
    startTransition(async () => {
      const outcome = await removeSenderDocumentAction(documentId);
      setRefused([]);
      setNotRemoved(outcome.ok ? null : outcome.message);
    });
  }

  return (
    <div className="space-y-3">
      <SenderDocumentList
        sender={sender}
        documents={documents}
        waiting={waiting}
        base="/app/settings/senders/documents"
        t={t}
        locale={locale}
        addButton={
          waiting
            ? (kind) => <AddFile kind={kind} disabled={pending} onFiles={(files) => add(kind, files)} />
            : undefined
        }
        removeButton={
          waiting
            ? (document) => (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => remove(document.id)}
                  aria-label={t.senderDocuments.removeFile(document.filename)}
                  className="py-1 text-danger-fg hover:underline disabled:text-muted"
                >
                  {t.common.remove}
                </button>
              )
            : undefined
        }
      />

      {pending ? (
        <p role="status" className="text-[12.5px] text-muted">
          {progress}
        </p>
      ) : null}
      {refused.length > 0 && !pending ? (
        <Notice tone="danger" title={t.senderDocuments.someNotAttached}>
          <RefusedFiles files={refused} />
        </Notice>
      ) : null}
      {notRemoved && !pending ? (
        <Notice tone="danger" title={t.senderDocuments.notRemoved}>
          {localizeServerText(notRemoved)}
        </Notice>
      ) : null}
    </div>
  );
}

/** The real input covers the button invisibly, as in FileDrop, so a click, a drop and a key all reach it. */
function AddFile({
  kind,
  disabled,
  onFiles,
}: {
  kind: SenderDocumentKind;
  disabled: boolean;
  onFiles: (files: File[]) => void;
}) {
  const t = useT();
  return (
    <span className="relative inline-flex min-h-9 shrink-0 items-center border border-line-strong bg-white px-3 text-ink hover:bg-subtle has-disabled:bg-subtle has-disabled:text-muted has-focus-visible:border-brand-500 has-focus-visible:shadow-[0_0_0_3px_var(--color-brand-100)]">
      <span aria-hidden="true">{t.senderDocuments.addFile}</span>
      <input
        type="file"
        multiple
        accept={SENDER_DOCUMENT_ACCEPT}
        disabled={disabled}
        aria-label={t.senderDocuments.addFileTo(t.senderDocuments.kinds[kind])}
        title=""
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          // Otherwise choosing the same file again fires nothing.
          event.target.value = "";
          if (files.length > 0) onFiles(files);
        }}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
    </span>
  );
}
