import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db, type DbOrTx } from "@/server/db";
import { senderDocuments, senderIdentities, type SenderDocumentKind } from "@/server/db/schema";
import { decryptBytes, encryptBytes } from "@/server/security/crypto";
import { recordAudit } from "@/server/audit";
import { enServerText } from "@/i18n/locales/en-server-text";
import { MAX_SENDER_DOCUMENTS } from "./sender-document-rules";

/**
 * Papers attached to a sender ID application.
 *
 * They include government IDs, so:
 *  - a file is stored encrypted, and only `openSenderDocument` reads it back;
 *  - what a file is comes from its own first bytes, never from its name or from
 *    the type the browser claims;
 *  - adding, removing and opening one are all recorded, without the file's name,
 *    which often is a person's name;
 *  - the business can change them only while the application is waiting, so what
 *    a reviewer decided on stays what they saw.
 *
 * Nothing here checks files for viruses, and nothing should suggest it does.
 */

const FILE_TYPES = [
  { contentType: "application/pdf", extension: "pdf", start: Buffer.from("%PDF-", "latin1") },
  { contentType: "image/jpeg", extension: "jpg", start: Buffer.from([0xff, 0xd8, 0xff]) },
  {
    contentType: "image/png",
    extension: "png",
    start: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
];

export type SenderDocument = {
  id: string;
  kind: SenderDocumentKind;
  filename: string;
  sizeBytes: number;
};

export type SenderDocumentOutcome = { ok: true; id: string } | { ok: false; message: string };

const refused = (message: string): SenderDocumentOutcome => ({ ok: false, message });

/**
 * The customer's name for a file, kept only so they recognise it. Some browsers
 * send a whole path, and invisible or direction-changing characters can make a
 * name read as something it is not.
 */
function displayName(raw: string): string {
  const name = (raw.split(/[\\/]/).pop() ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  const characters = [...(name || "document")];
  return characters.length > 120 ? `${characters.slice(0, 119).join("")}…` : characters.join("");
}

/**
 * The application, if it belongs to this organization and is still waiting.
 * Locked until the change commits: a decision made at the same moment either
 * sees the change or comes first and refuses it, and two uploads cannot both
 * take the last place.
 */
async function lockPendingSender(tx: DbOrTx, organizationId: string, senderId: string) {
  const [sender] = await tx
    .select({ id: senderIdentities.id, value: senderIdentities.value })
    .from(senderIdentities)
    .where(
      and(
        eq(senderIdentities.id, senderId),
        eq(senderIdentities.organizationId, organizationId),
        eq(senderIdentities.status, "PENDING"),
      ),
    )
    .for("update")
    .limit(1);
  return sender;
}

export async function attachSenderDocument(input: {
  organizationId: string;
  userId: string;
  senderId: string;
  kind: SenderDocumentKind;
  filename: string;
  bytes: Buffer;
}): Promise<SenderDocumentOutcome> {
  const type = FILE_TYPES.find(({ start }) => input.bytes.subarray(0, start.length).equals(start));
  if (!type) return refused(enServerText.documentWrongType);

  const contentEncrypted = encryptBytes(input.bytes);

  return db.transaction(async (tx) => {
    const sender = await lockPendingSender(tx, input.organizationId, input.senderId);
    if (!sender) return refused(enServerText.documentsLocked);

    const held = await tx.$count(senderDocuments, eq(senderDocuments.senderIdentityId, sender.id));
    if (held >= MAX_SENDER_DOCUMENTS) {
      return refused(enServerText.tooManyDocuments(String(MAX_SENDER_DOCUMENTS)));
    }

    const [row] = await tx
      .insert(senderDocuments)
      .values({
        organizationId: input.organizationId,
        senderIdentityId: sender.id,
        kind: input.kind,
        filename: displayName(input.filename),
        contentType: type.contentType,
        sizeBytes: input.bytes.length,
        contentEncrypted,
        uploadedBy: input.userId,
      })
      .returning({ id: senderDocuments.id });

    await recordAudit(
      {
        action: "sender.document_added",
        organizationId: input.organizationId,
        actorUserId: input.userId,
        objectType: "sender_document",
        objectId: row!.id,
        metadata: { sender: sender.value, kind: input.kind, sizeBytes: input.bytes.length },
      },
      tx,
    );
    return { ok: true, id: row!.id };
  });
}

export async function removeSenderDocument(input: {
  organizationId: string;
  userId: string;
  documentId: string;
}): Promise<SenderDocumentOutcome> {
  return db.transaction(async (tx) => {
    const [document] = await tx
      .select({ senderId: senderDocuments.senderIdentityId, kind: senderDocuments.kind })
      .from(senderDocuments)
      .where(
        and(
          eq(senderDocuments.id, input.documentId),
          eq(senderDocuments.organizationId, input.organizationId),
        ),
      )
      .limit(1);
    if (!document) return refused(enServerText.documentGone);

    const sender = await lockPendingSender(tx, input.organizationId, document.senderId);
    if (!sender) return refused(enServerText.documentsLocked);

    await tx.delete(senderDocuments).where(eq(senderDocuments.id, input.documentId));
    await recordAudit(
      {
        action: "sender.document_removed",
        organizationId: input.organizationId,
        actorUserId: input.userId,
        objectType: "sender_document",
        objectId: input.documentId,
        metadata: { sender: sender.value, kind: document.kind },
      },
      tx,
    );
    return { ok: true, id: input.documentId };
  });
}

/**
 * What is attached to each application, by sender id, without the files.
 *
 * A business's own page passes its organization; the reviewer's passes the
 * applications it is showing.
 */
export async function listSenderDocuments(
  scope: { organizationId: string } | { senderIds: string[] },
  tx: DbOrTx = db,
): Promise<Map<string, SenderDocument[]>> {
  const rows = await tx
    .select({
      senderId: senderDocuments.senderIdentityId,
      id: senderDocuments.id,
      kind: senderDocuments.kind,
      filename: senderDocuments.filename,
      sizeBytes: senderDocuments.sizeBytes,
    })
    .from(senderDocuments)
    .where(
      "organizationId" in scope
        ? eq(senderDocuments.organizationId, scope.organizationId)
        : inArray(senderDocuments.senderIdentityId, scope.senderIds),
    )
    .orderBy(asc(senderDocuments.kind), asc(senderDocuments.createdAt));

  const bySender = new Map<string, SenderDocument[]>();
  for (const { senderId, ...document } of rows) {
    bySender.set(senderId, [...(bySender.get(senderId) ?? []), document]);
  }
  return bySender;
}

/** Who is opening a file. A business reaches only its own; a platform admin reviews them all. */
export type SenderDocumentReader =
  | { kind: "BUSINESS"; organizationId: string; userId: string }
  | { kind: "PLATFORM_ADMIN"; userId: string };

/** One file, decrypted, or null when it is gone or is another business's. */
export async function openSenderDocument(
  documentId: string,
  reader: SenderDocumentReader,
): Promise<{ filename: string; contentType: string; content: Buffer } | null> {
  const [document] = await db
    .select({
      organizationId: senderDocuments.organizationId,
      kind: senderDocuments.kind,
      contentType: senderDocuments.contentType,
      contentEncrypted: senderDocuments.contentEncrypted,
      sender: senderIdentities.value,
    })
    .from(senderDocuments)
    .innerJoin(senderIdentities, eq(senderIdentities.id, senderDocuments.senderIdentityId))
    .where(
      and(
        eq(senderDocuments.id, documentId),
        reader.kind === "BUSINESS"
          ? eq(senderDocuments.organizationId, reader.organizationId)
          : undefined,
      ),
    )
    .limit(1);
  if (!document) return null;

  const content = decryptBytes(document.contentEncrypted);

  await recordAudit({
    action:
      reader.kind === "BUSINESS" ? "sender.document_opened" : "admin.sender_document_opened",
    organizationId: document.organizationId,
    actorUserId: reader.userId,
    actorKind: reader.kind === "BUSINESS" ? "USER" : "PLATFORM_ADMIN",
    objectType: "sender_document",
    objectId: documentId,
    metadata: { sender: document.sender, kind: document.kind },
  });

  // Named for what it is, so a saved copy is recognisable when the papers are
  // passed on, and plain ASCII, so it is safe in a header.
  const extension = FILE_TYPES.find((type) => type.contentType === document.contentType)!.extension;
  const name = `${document.sender} ${document.kind}`.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return { filename: `${name}.${extension}`, contentType: document.contentType, content };
}
