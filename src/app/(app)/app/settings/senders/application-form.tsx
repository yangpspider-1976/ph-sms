"use client";

import { useState, useTransition } from "react";
import { applyForSenderAction } from "@/server/actions/senders";
import {
  MAX_SENDER_DOCUMENTS,
  SENDER_DOCUMENT_ACCEPT,
  SENDER_DOCUMENT_KINDS,
} from "@/server/domain/sender-document-rules";
import { Button, Field, FormCard, Input, Notice, Textarea } from "@/components/ui";
import { FileDrop } from "@/components/file-drop";
import { useServerText, useT } from "@/i18n/client";
import { keepValuesOnSubmit } from "@/components/form-submit";
import { RefusedFiles, useAttachFiles, type RefusedFile } from "./use-attach-files";

type Result = { ok: boolean; message?: string; refused?: RefusedFile[] };

export function SenderApplicationForm({
  maxUploadBytes,
  retentionDays,
  demo,
}: {
  maxUploadBytes: number;
  /** How long the papers are kept once the application is decided. */
  retentionDays: number;
  /** On the demo site everyone shares the logins, and so the papers. */
  demo: boolean;
}) {
  const t = useT();
  const { check, attach } = useAttachFiles(maxUploadBytes);

  const [result, setResult] = useState<Result | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(formData: FormData, form?: HTMLFormElement) {
    const files = SENDER_DOCUMENT_KINDS.flatMap((kind) => {
      const chosen = formData.getAll(kind);
      // The application is sent without them: together they would pass the
      // limit on one request. An empty box submits a file with no name.
      formData.delete(kind);
      return chosen.flatMap((file) =>
        file instanceof File && file.name !== "" ? [{ kind, file }] : [],
      );
    });

    // Nothing is sent until every file is one the server would take.
    const refused = check(files);
    if (refused.length > 0) return setResult({ ok: false, refused });
    if (files.length > MAX_SENDER_DOCUMENTS) {
      const message = t.serverText.tooManyDocuments(String(MAX_SENDER_DOCUMENTS));
      return setResult({ ok: false, message });
    }

    startTransition(async () => {
      const { ok, message, senderId } = await applyForSenderAction(formData);
      if (!ok || !senderId) return setResult({ ok, message });

      const failed = await attach(senderId, files, (n) =>
        setProgress(t.senderDocuments.attaching(n, files.length)),
      );
      setProgress(null);
      setResult({ ok, message, refused: failed });
      form?.reset();
    });
  }

  return (
    <FormCard title={t.settings.senders.applyTitle} description={t.settings.senders.applyIntro}>
      <form action={submit} onSubmit={keepValuesOnSubmit(submit)} className="space-y-4">
        <Field
          label={t.settings.senders.senderIdLabel}
          htmlFor="value"
          required
          hint={t.settings.senders.senderIdHint}
        >
          <Input
            id="value"
            name="value"
            required
            maxLength={11}
            placeholder="YOURBRAND"
            className="uppercase"
          />
        </Field>

        <Field
          label={t.settings.senders.relationLabel}
          htmlFor="evidenceNote"
          required
          hint={t.settings.senders.relationHint}

        >
          <Textarea
            id="evidenceNote"
            name="evidenceNote"
            rows={3}
            required
            placeholder={t.settings.senders.relationPlaceholder}
          />
        </Field>

        <fieldset className="space-y-2.5">
          <legend className="field-label">{t.senderDocuments.title}</legend>
          <p className="text-[12.5px] text-muted">
            {t.senderDocuments.intro(Math.round(maxUploadBytes / 1024 / 1024))}
          </p>
          {demo ? (
            <Notice tone="warning" title={t.senderDocuments.demoTitle}>
              {t.senderDocuments.demoBody}
            </Notice>
          ) : null}
          {SENDER_DOCUMENT_KINDS.map((kind) => (
            <FileDrop
              key={kind}
              id={`document-${kind}`}
              name={kind}
              accept={SENDER_DOCUMENT_ACCEPT}
              multiple
              title={t.senderDocuments.kinds[kind]}
              hint={t.senderDocuments.hints[kind]}
            />
          ))}
          <p className="text-[12.5px] text-muted">{t.senderDocuments.handling(retentionDays)}</p>
        </fieldset>

        {result && !pending ? <ResultNotice result={result} /> : null}

        <Button type="submit" disabled={pending}>
          {pending ? (progress ?? t.settings.senders.applying) : t.settings.senders.apply}
        </Button>
      </form>
    </FormCard>
  );
}

function ResultNotice({ result }: { result: Result }) {
  const t = useT();
  const localizeServerText = useServerText();

  const files = result.refused?.length ? <RefusedFiles files={result.refused} /> : null;
  if (result.ok && files) {
    return (
      <Notice tone="warning" title={t.senderDocuments.someNotAttached}>
        {t.senderDocuments.addAgain}
        {files}
      </Notice>
    );
  }
  return (
    <Notice
      tone={result.ok ? "success" : "danger"}
      title={result.ok ? t.settings.senders.submitted : t.settings.senders.notSubmitted}
    >
      {localizeServerText(result.message)}
      {files}
    </Notice>
  );
}
