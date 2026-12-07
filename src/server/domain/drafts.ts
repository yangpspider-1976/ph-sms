import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/server/db";
import { campaignDrafts } from "@/server/db/schema";
import { encrypt, decrypt } from "@/server/security/crypto";

export const draftSchema = z.object({
  mode: z.enum(["manual", "csv", "group"]), pasted: z.string().max(500_000),
  importId: z.uuid().nullable(), groupId: z.union([z.uuid(), z.literal("")]), senderId: z.union([z.uuid(), z.literal("")]),
  body: z.string().max(10000), purpose: z.enum(["PROMOTIONAL", "INFORMATIONAL"]),
  timing: z.enum(["now", "later"]), scheduledAt: z.string().max(32),
});
export type DraftValues = z.infer<typeof draftSchema>;
export type DraftRef = { id: string; version: number };
export function draftOwner(organizationId: string, userId: string) {
  return and(eq(campaignDrafts.organizationId, organizationId), eq(campaignDrafts.userId, userId));
}
export async function saveDraft(organizationId: string, userId: string, ref: DraftRef, name: string, values: DraftValues) {
  const payload = encrypt(JSON.stringify(values));
  const fields = { name, payload, updatedAt: new Date(), version: ref.version + 1 };
  const rows = ref.version === 0
    ? await db.insert(campaignDrafts).values({ ...fields, id: ref.id, organizationId, userId })
        .onConflictDoNothing().returning({ version: campaignDrafts.version })
    : await db.update(campaignDrafts).set(fields).where(and(draftOwner(organizationId, userId),
        eq(campaignDrafts.id, ref.id), eq(campaignDrafts.version, ref.version))).returning({ version: campaignDrafts.version });
  return rows[0]?.version ?? null;
}
export async function loadDraft(organizationId: string, userId: string, id: string) {
  const [row] = await db.select().from(campaignDrafts).where(and(draftOwner(organizationId, userId), eq(campaignDrafts.id, id)));
  if (!row) return null;
  return { id, version: row.version, name: row.name, values: draftSchema.parse(JSON.parse(decrypt(row.payload))) };
}
export async function listDrafts(organizationId: string, userId: string) {
  return db.select({ id: campaignDrafts.id, name: campaignDrafts.name, updatedAt: campaignDrafts.updatedAt })
    .from(campaignDrafts).where(draftOwner(organizationId, userId)).orderBy(desc(campaignDrafts.updatedAt));
}
