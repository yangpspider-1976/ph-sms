import "server-only";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/server/db";
import { appConfig, appConfigVersions } from "@/server/db/schema";
import { env } from "@/server/env";
import { recordAudit } from "@/server/audit";
import { DEMO_PACKAGES } from "@/server/providers/payments";

const centavos = z.number().int().positive().max(2_147_483_647);
export const catalogSchema = z.array(z.object({
  code: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
  label: z.string().trim().min(1).max(100),
  amountCentavos: centavos,
  creditCentavos: centavos,
  currency: z.literal("PHP"),
})).max(50).refine(rows => new Set(rows.map(row => row.code)).size === rows.length);

const catalogKey = () => `creditPackages:${env.APP_MODE}`;

export async function getCatalog() {
  const [row] = await db.select().from(appConfig).where(eq(appConfig.key, catalogKey()));
  if (row) return { version: row.version, packages: catalogSchema.parse(row.value) };
  return { version: 0, packages: env.APP_MODE === "LIVE" ? [] : DEMO_PACKAGES };
}

export async function saveCatalog(value: unknown, expectedVersion: number, actorUserId: string) {
  const packages = catalogSchema.parse(value);
  const key = catalogKey();
  const version = expectedVersion + 1;
  return db.transaction(async tx => {
    const fields = { version, value: packages, updatedBy: actorUserId };
    const [saved] = expectedVersion === 0
      ? await tx.insert(appConfig).values({ key, ...fields, mode: env.APP_MODE })
          .onConflictDoNothing().returning({ version: appConfig.version })
      : await tx.update(appConfig).set({ ...fields, updatedAt: new Date() })
          .where(and(eq(appConfig.key, key), eq(appConfig.version, expectedVersion))).returning({ version: appConfig.version });
    if (!saved) return false;
    await tx.insert(appConfigVersions).values({ key, version, value: packages, updatedBy: actorUserId, mode: env.APP_MODE });
    await recordAudit({ action: "admin.packages_changed", actorKind: "PLATFORM_ADMIN", actorUserId,
      objectType: "app_config", objectId: key, metadata: { version, codes: packages.map(pkg => pkg.code) } }, tx);
    return true;
  });
}
