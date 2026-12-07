"use server";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/server/db";
import { abuseComplaints } from "@/server/db/schema";
import { requirePlatformAdmin } from "@/server/auth/context";
import { recordAudit } from "@/server/audit";

export async function reviewComplaint(form: FormData): Promise<void> {
  const admin = await requirePlatformAdmin();
  const reference = form.get("reference");
  const next = form.get("next");
  if (typeof reference !== "string" || (next !== "REVIEWING" && next !== "RESOLVED")) return;
  await db.transaction(async tx => {
    const [changed] = await tx.update(abuseComplaints)
      .set({ status: next, assignedTo: admin.id, updatedAt: new Date() })
      .where(and(eq(abuseComplaints.reference, reference), eq(abuseComplaints.status, next === "REVIEWING" ? "OPEN" : "REVIEWING")))
      .returning({ org: abuseComplaints.organizationId });
    if (changed) await recordAudit({ action: "abuse.complaint_updated", actorKind: "PLATFORM_ADMIN",
      actorUserId: admin.id, organizationId: changed.org, objectType: "support_request",
      objectId: reference, metadata: { status: next } }, tx);
  });
  revalidatePath("/admin/abuse");
}
