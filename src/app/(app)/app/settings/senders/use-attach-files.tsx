"use client";

import { attachSenderDocumentAction } from "@/server/actions/senders";
import type { SenderDocumentKind } from "@/server/db/schema";
import { senderDocumentProblem } from "@/server/domain/sender-document-rules";
import { useServerText, useT } from "@/i18n/client";

export type ChosenFile = { kind: SenderDocumentKind; file: File };

/** A file that was not attached, and why, in the reader's language. */
export type RefusedFile = { name: string; reason: string };

/** Attaching files to an application, for the form and for the list below it. */
export function useAttachFiles(maxUploadBytes: number) {
  const t = useT();
  const localizeServerText = useServerText();

  /** Why the server would refuse this file, found without sending it. */
  function problem(file: File): string | null {
    switch (senderDocumentProblem(file, maxUploadBytes)) {
      case "EMPTY":
        return t.serverText.fileEmpty;
      case "TOO_LARGE":
        return t.serverText.uploadTooLarge(String(Math.round(maxUploadBytes / 1024 / 1024)));
      case "WRONG_TYPE":
        return t.serverText.documentWrongType;
      default:
        return null;
    }
  }

  async function send(senderId: string, { kind, file }: ChosenFile): Promise<string | null> {
    const body = new FormData();
    body.set("senderId", senderId);
    body.set("kind", kind);
    body.set("file", file);
    try {
      const outcome = await attachSenderDocumentAction(body);
      return outcome.ok ? null : localizeServerText(outcome.message);
    } catch {
      // A rejected request (network, or a proxy refusing the body) would
      // otherwise replace the whole page with an error screen.
      return t.contactsExtra.uploadFailed;
    }
  }

  return {
    /** The chosen files that would be refused. */
    check(files: ChosenFile[]): RefusedFile[] {
      return files.flatMap(({ file }) => {
        const reason = problem(file);
        return reason ? [{ name: file.name, reason }] : [];
      });
    },

    /** Attaches the files, one request each, and returns those that were not. */
    async attach(
      senderId: string,
      files: ChosenFile[],
      onFile: (position: number) => void,
    ): Promise<RefusedFile[]> {
      const refused: RefusedFile[] = [];
      for (const [index, chosen] of files.entries()) {
        onFile(index + 1);
        const reason = problem(chosen.file) ?? (await send(senderId, chosen));
        if (reason) refused.push({ name: chosen.file.name, reason });
      }
      return refused;
    },
  };
}

export function RefusedFiles({ files }: { files: RefusedFile[] }) {
  return (
    <ul className="mt-1 list-disc space-y-0.5 pl-4">
      {files.map(({ name, reason }, index) => (
        <li key={index} className="[overflow-wrap:anywhere]">
          {name}: {reason}
        </li>
      ))}
    </ul>
  );
}
