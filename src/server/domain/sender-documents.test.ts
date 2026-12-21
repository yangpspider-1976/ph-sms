import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { closeDb, db, resetDb } from "@/test/db";
import { createTenant, type Tenant } from "@/test/fixtures";
import { auditEvents, senderDocuments, senderIdentities } from "@/server/db/schema";
import { enServerText } from "@/i18n/locales/en-server-text";
import { MOCK_DEFAULTS } from "@/server/config";
import { runRetention } from "@/server/jobs/retention";
import {
  attachSenderDocument,
  listSenderDocuments,
  openSenderDocument,
  removeSenderDocument,
} from "./sender-documents";
import {
  MAX_SENDER_DOCUMENTS,
  missingSenderDocuments,
  senderDocumentProblem,
} from "./sender-document-rules";
import { applyForSender, listSenders } from "./senders";

/**
 * The papers on a sender ID application. They include government IDs, so the
 * cases that matter are who can reach one, what is accepted as one, and when
 * they are gone.
 */

const PDF = Buffer.from("%PDF-1.7\nsample letter\n%%EOF\n", "latin1");
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("sample image"),
]);

let alpha: Tenant;
let beta: Tenant;
let senderId: string;

const apply = (tenant: Tenant, value = "BRAND") =>
  applyForSender({
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    value,
    evidenceNote: "Our registered trading name.",
  });

const attach = (
  overrides: Partial<Parameters<typeof attachSenderDocument>[0]> = {},
  tenant = alpha,
) =>
  attachSenderDocument({
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    senderId,
    kind: "AUTHORIZATION_LETTER",
    filename: "letter.pdf",
    bytes: PDF,
    ...overrides,
  });

const attached = async () =>
  (await listSenderDocuments({ senderIds: [senderId] })).get(senderId) ?? [];

const decide = (status: "APPROVED" | "REJECTED" | "REVOKED", decidedAt = new Date()) =>
  db
    .update(senderIdentities)
    .set({ status, decidedAt, decisionReason: "Letter is not signed" })
    .where(eq(senderIdentities.id, senderId));

beforeEach(async () => {
  await resetDb();
  alpha = await createTenant({ name: "Tenant Alpha" });
  beta = await createTenant({ name: "Tenant Beta" });
  senderId = (await apply(alpha))!;
});

afterAll(closeDb);

describe("attaching a paper", () => {
  it("stores it encrypted and gives it back byte for byte", async () => {
    const outcome = await attach();
    expect(outcome.ok).toBe(true);
    expect(await attached()).toEqual([
      {
        id: expect.any(String),
        kind: "AUTHORIZATION_LETTER",
        filename: "letter.pdf",
        sizeBytes: PDF.length,
      },
    ]);

    const [row] = await db.select().from(senderDocuments);
    expect(row!.contentEncrypted.includes(Buffer.from("sample letter"))).toBe(false);

    const opened = await openSenderDocument(row!.id, {
      kind: "BUSINESS",
      organizationId: alpha.organizationId,
      userId: alpha.userId,
    });
    expect(opened).toEqual({
      filename: "brand-authorization-letter.pdf",
      contentType: "application/pdf",
      content: PDF,
    });
  });

  it("does not open a stored file that has been altered", async () => {
    await attach();
    const [row] = await db.select().from(senderDocuments);
    const altered = Buffer.from(row!.contentEncrypted);
    altered[altered.length - 1]! ^= 1;
    await db.update(senderDocuments).set({ contentEncrypted: altered });
    await expect(
      openSenderDocument(row!.id, { kind: "PLATFORM_ADMIN", userId: beta.userId }),
    ).rejects.toThrow();
  });

  it("goes by what the file is, not by what it is called", async () => {
    // A page renamed to look like a letter would run as a page if we served it.
    const disguised = await attach({ bytes: Buffer.from("<html><script>1</script></html>") });
    expect(disguised).toEqual({ ok: false, message: enServerText.documentWrongType });
    expect(await attach({ bytes: Buffer.alloc(0) })).toMatchObject({ ok: false });
    expect(await attached()).toEqual([]);

    const mislabelled = await attach({ filename: "passport.pdf", bytes: PNG, kind: "SIGNATORY_ID" });
    const opened = await openSenderDocument((mislabelled as { id: string }).id, {
      kind: "PLATFORM_ADMIN",
      userId: beta.userId,
    });
    expect(opened).toMatchObject({ contentType: "image/png", filename: "brand-signatory-id.png" });
  });

  it("keeps a file name only as something to read", async () => {
    await attach({ filename: "C:\\Users\\Ana\\letter.pdf" });
    await attach({ filename: "../../etc/letter.pdf" });
    // The right-to-left override makes "gpj.exe" read as "exe.jpg".
    await attach({ filename: "id\u202Egpj.exe\r\n" });
    await attach({ filename: `${"a".repeat(300)}.pdf` });
    await attach({ filename: "" });
    const names = (await attached()).map((document) => document.filename);
    expect(names).toEqual(["letter.pdf", "letter.pdf", "idgpj.exe", `${"a".repeat(119)}…`, "document"]);
  });

  it("holds ten files, however many arrive at once", async () => {
    const outcomes = await Promise.all(
      Array.from({ length: MAX_SENDER_DOCUMENTS + 3 }, () => attach({ kind: "SIGNATORY_ID" })),
    );
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(MAX_SENDER_DOCUMENTS);
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual(
      Array(3).fill({ ok: false, message: enServerText.tooManyDocuments("10") }),
    );
    expect(await attached()).toHaveLength(MAX_SENDER_DOCUMENTS);
  });

  it("records what was done without the file's name, which is often a person's", async () => {
    const outcome = (await attach({ filename: "Ana Reyes passport.pdf" })) as { id: string };
    await openSenderDocument(outcome.id, { kind: "PLATFORM_ADMIN", userId: beta.userId });
    await removeSenderDocument({
      organizationId: alpha.organizationId,
      userId: alpha.userId,
      documentId: outcome.id,
    });

    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectType, "sender_document"));
    expect(events.map((event) => [event.action, event.actorKind, event.actorUserId]).sort()).toEqual([
      ["admin.sender_document_opened", "PLATFORM_ADMIN", beta.userId],
      ["sender.document_added", "USER", alpha.userId],
      ["sender.document_removed", "USER", alpha.userId],
    ]);
    expect(events.every((event) => event.objectId === outcome.id)).toBe(true);
    expect(events.every((event) => event.organizationId === alpha.organizationId)).toBe(true);
    expect(JSON.stringify(events)).not.toContain("Ana");
  });
});

describe("another business", () => {
  it("cannot attach, open, remove or list", async () => {
    const { id } = (await attach()) as { id: string };
    const other = { organizationId: beta.organizationId, userId: beta.userId };

    expect(await attach({}, beta)).toEqual({ ok: false, message: enServerText.documentsLocked });
    expect(await openSenderDocument(id, { kind: "BUSINESS", ...other })).toBeNull();
    expect(await removeSenderDocument({ ...other, documentId: id })).toEqual({
      ok: false,
      message: enServerText.documentGone,
    });
    expect((await listSenderDocuments({ organizationId: beta.organizationId })).size).toBe(0);
    expect(await attached()).toHaveLength(1);
  });
});

describe("once the application is decided", () => {
  it("the papers stay as the reviewer saw them, and still open", async () => {
    const { id } = (await attach()) as { id: string };
    const owner = { organizationId: alpha.organizationId, userId: alpha.userId };

    for (const status of ["APPROVED", "REJECTED", "REVOKED"] as const) {
      await decide(status);
      const locked = { ok: false, message: enServerText.documentsLocked };
      expect(await attach()).toEqual(locked);
      expect(await removeSenderDocument({ ...owner, documentId: id })).toEqual(locked);
      expect(await openSenderDocument(id, { kind: "BUSINESS", ...owner })).not.toBeNull();
    }
    expect(await attached()).toHaveLength(1);
  });
});

describe("applying again", () => {
  it("reopens a rejected name with its papers, and keeps the reason on record", async () => {
    const { id } = (await attach()) as { id: string };
    await db
      .update(senderIdentities)
      .set({ createdAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(senderIdentities.id, senderId));
    await decide("REJECTED");

    expect(await apply(alpha)).toBe(senderId);
    const [sender] = await listSenders(alpha.organizationId);
    expect(sender).toMatchObject({
      id: senderId,
      status: "PENDING",
      decidedAt: null,
      decidedBy: null,
      decisionReason: null,
    });
    expect(Date.now() - sender!.createdAt.getTime()).toBeLessThan(60_000);

    expect((await attached()).map((document) => document.id)).toEqual([id]);
    expect(await attach({ filename: "signed letter.pdf" })).toMatchObject({ ok: true });

    const applications = await db
      .select({ metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "sender.applied"), eq(auditEvents.objectId, senderId)))
      .orderBy(auditEvents.createdAt);
    expect(applications.map((event) => event.metadata)).toEqual([
      { sender: "BRAND" },
      { sender: "BRAND", rejectedBefore: "Letter is not signed" },
    ]);
  });

  it("is refused while the name is waiting, approved or revoked", async () => {
    expect(await apply(alpha)).toBeNull();
    for (const status of ["APPROVED", "REVOKED"] as const) {
      await decide(status);
      expect(await apply(alpha)).toBeNull();
      const [sender] = await db
        .select({ status: senderIdentities.status })
        .from(senderIdentities)
        .where(eq(senderIdentities.id, senderId));
      expect(sender!.status).toBe(status);
    }
  });

  it("does not touch another business's application for the same name", async () => {
    await decide("REJECTED");
    const theirs = await apply(beta);
    expect(theirs).not.toBeNull();
    expect(theirs).not.toBe(senderId);
  });

  it("takes one of two first applications sent together", async () => {
    const outcomes = await Promise.all([apply(beta, "NEWNAME"), apply(beta, "NEWNAME")]);
    expect(outcomes.filter((id) => id !== null)).toHaveLength(1);
  });
});

describe("how long papers are kept", () => {
  const days = (n: number) => new Date(Date.now() + n * 86_400_000);
  const window = MOCK_DEFAULTS.senderDocumentRetentionDays;

  it("deletes them once the window after the decision has passed, not the decision", async () => {
    await attach();
    await decide("APPROVED");

    expect((await runRetention(MOCK_DEFAULTS, days(window - 1))).senderDocumentsDeleted).toBe(0);
    expect(await attached()).toHaveLength(1);

    expect((await runRetention(MOCK_DEFAULTS, days(window + 1))).senderDocumentsDeleted).toBe(1);
    expect(await attached()).toEqual([]);
    expect(await listSenders(alpha.organizationId)).toContainEqual(
      expect.objectContaining({ id: senderId, status: "APPROVED" }),
    );
  });

  it("keeps them while the application waits, also the second time", async () => {
    await attach();
    expect((await runRetention(MOCK_DEFAULTS, days(window * 10))).senderDocumentsDeleted).toBe(0);

    await decide("REJECTED", days(-window - 1));
    await apply(alpha);
    expect((await runRetention(MOCK_DEFAULTS)).senderDocumentsDeleted).toBe(0);
    expect(await attached()).toHaveLength(1);
  });
});

describe("the rules the browser shares", () => {
  it("names what an application still lacks, but never the General Information Sheet", () => {
    expect(missingSenderDocuments([])).toEqual([
      "AUTHORIZATION_LETTER",
      "BUSINESS_REGISTRATION",
      "SIGNATORY_ID",
    ]);
    expect(
      missingSenderDocuments([{ kind: "SIGNATORY_ID" }, { kind: "AUTHORIZATION_LETTER" }]),
    ).toEqual(["BUSINESS_REGISTRATION"]);
  });

  it("says why a file would be refused before it is sent", () => {
    const problem = (name: string, size = 1000, type = "") =>
      senderDocumentProblem({ name, size, type }, 4096);
    expect(problem("letter.PDF")).toBeNull();
    expect(problem("id.jpeg")).toBeNull();
    // Phones hand over photos with no useful name.
    expect(problem("image", 1000, "image/jpeg")).toBeNull();
    expect(problem("letter.docx")).toBe("WRONG_TYPE");
    expect(problem("letter.pdf", 0)).toBe("EMPTY");
    expect(problem("letter.pdf", 4096)).toBeNull();
    expect(problem("letter.pdf", 4097)).toBe("TOO_LARGE");
  });
});
