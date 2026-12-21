import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/server/db";
import { senderIdentities } from "@/server/db/schema";
import { recordAudit } from "@/server/audit";
import { isUniqueViolation } from "./wallet";

/**
 * An organization's sender identities, newest first, whatever their status.
 *
 * Kept out of the actions file: every export there can be called from a
 * browser, and this trusts the organization id it is given.
 */
export async function listSenders(organizationId: string) {
  return db
    .select()
    .from(senderIdentities)
    .where(eq(senderIdentities.organizationId, organizationId))
    .orderBy(desc(senderIdentities.createdAt));
}

/**
 * Applies for a name, or applies again for one that was rejected: a reviewer
 * who asks for a better letter has to be able to get it. Returns the sender's
 * id, or null when the organization already has the name in any other status:
 * a revoked name stays revoked, and one that is waiting or approved needs no
 * second application.
 */
export async function applyForSender(input: {
  organizationId: string;
  userId: string;
  value: string;
  evidenceNote: string;
}): Promise<string | null> {
  const { organizationId, value } = input;
  const application = {
    // Always PENDING. A customer cannot approve their own sender.
    status: "PENDING" as const,
    supportsInboundReplies: false,
    evidenceNote: input.evidenceNote,
  };

  try {
    return await db.transaction(async (tx) => {
      const [earlier] = await tx
        .select({
          id: senderIdentities.id,
          status: senderIdentities.status,
          reason: senderIdentities.decisionReason,
        })
        .from(senderIdentities)
        .where(
          and(eq(senderIdentities.organizationId, organizationId), eq(senderIdentities.value, value)),
        )
        .for("update")
        .limit(1);
      if (earlier && earlier.status !== "REJECTED") return null;

      const now = new Date();
      const [sender] = earlier
        ? await tx
            .update(senderIdentities)
            // Its papers stay attached. The dates start over: it is a new
            // application, at the top of the queue and waiting for a decision.
            .set({
              ...application,
              decidedBy: null,
              decidedAt: null,
              decisionReason: null,
              createdAt: now,
              updatedAt: now,
            })
            .where(eq(senderIdentities.id, earlier.id))
            .returning({ id: senderIdentities.id })
        : await tx
            .insert(senderIdentities)
            .values({ organizationId, value, ...application })
            .returning({ id: senderIdentities.id });

      await recordAudit(
        {
          action: "sender.applied",
          organizationId,
          actorUserId: input.userId,
          objectType: "sender_identity",
          objectId: sender!.id,
          // The reason leaves the row when it is reopened, so it is kept here.
          metadata: { sender: value, ...(earlier ? { rejectedBefore: earlier.reason ?? true } : {}) },
        },
        tx,
      );
      return sender!.id;
    });
  } catch (err) {
    // Two first applications at the same moment: the second finds the first's.
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}
