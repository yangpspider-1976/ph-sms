import type { SenderDocumentKind } from "@/server/db/schema";

/**
 * The papers that go with a sender ID application.
 *
 * The networks (Smart, which also carries DITO, and Globe) register a name only
 * with these. Shared by the forms and the server, so nothing here is server-only.
 */

/** Every kind, in the order the forms and the reviewer list them. */
export const SENDER_DOCUMENT_KINDS = [
  "AUTHORIZATION_LETTER",
  "BUSINESS_REGISTRATION",
  "GENERAL_INFORMATION_SHEET",
  "SIGNATORY_ID",
] as const satisfies readonly SenderDocumentKind[];

/** Files one application can hold: four kinds, with room for several IDs or pages. */
export const MAX_SENDER_DOCUMENTS = 10;

/** What a file picker offers. The server goes by the file's own bytes instead. */
export const SENDER_DOCUMENT_ACCEPT = ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png";

/**
 * What an application still lacks. The General Information Sheet is never
 * counted: only a company registered with the SEC has one, and the networks do
 * not ask for it with a DTI certificate.
 */
export function missingSenderDocuments(
  attached: ReadonlyArray<{ kind: SenderDocumentKind }>,
): SenderDocumentKind[] {
  return SENDER_DOCUMENT_KINDS.filter(
    (kind) =>
      kind !== "GENERAL_INFORMATION_SHEET" && !attached.some((document) => document.kind === kind),
  );
}

/**
 * Why a chosen file would be refused, so the browser can say so before sending
 * it. The server repeats every check.
 */
export function senderDocumentProblem(
  file: { name: string; type: string; size: number },
  maxBytes: number,
): "EMPTY" | "TOO_LARGE" | "WRONG_TYPE" | null {
  if (file.size === 0) return "EMPTY";
  if (file.size > maxBytes) return "TOO_LARGE";
  const accepted =
    /\.(pdf|jpe?g|png)$/i.test(file.name) ||
    ["application/pdf", "image/jpeg", "image/png"].includes(file.type);
  return accepted ? null : "WRONG_TYPE";
}
