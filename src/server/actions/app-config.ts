"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePlatformAdmin } from "@/server/auth/context";
import {
  clearConfigValue,
  ConfigError,
  EDITABLE_KEYS,
  setConfigValue,
  setContentPolicy,
  setPromotionalSelfService,
  type EditableKey,
} from "@/server/domain/app-config";
import { contentPolicySchema } from "@/server/domain/content-checks";
import { enServerText } from "@/i18n/locales/en-server-text";

import { getDictionary } from "@/i18n/server";
import { saveCatalog, catalogSchema } from "@/server/domain/package-catalog";

export async function saveCatalogAction(form: FormData): Promise<ConfigActionResult> {
  const admin = await requirePlatformAdmin();
  const t = (await getDictionary()).adminPricing;
  const raw = form.get("packages");
  const version = z.string().regex(/^\d+$/).safeParse(form.get("version"));
  if (typeof raw !== "string" || raw.length > 30_000 || !version.success) return { ok: false, message: t.invalid };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { ok: false, message: t.invalid }; }
  const parsed = catalogSchema.safeParse(value);
  if (!parsed.success) return { ok: false, message: t.invalid };
  const saved = await saveCatalog(parsed.data, Number(version.data), admin.id);
  revalidatePath("/admin/pricing");
  revalidatePath("/app/credits");
  return { ok: saved, message: saved ? t.saved : t.changed };
}

export type ConfigActionResult = { ok: boolean; message: string };

const valueSchema = z.object({
  key: z.enum(EDITABLE_KEYS),
  value: z.coerce.number().int(),
});

// The settings editor's messages are built from the server-text dictionary, so
// the editor can show them in the reader's language.
export async function setConfigValueAction(formData: FormData): Promise<ConfigActionResult> {
  const admin = await requirePlatformAdmin();

  const parsed = valueSchema.safeParse({
    key: formData.get("key"),
    value: formData.get("value"),
  });
  if (!parsed.success) {
    return { ok: false, message: enServerText.settingOrValueNotValid };
  }

  try {
    await setConfigValue({
      key: parsed.data.key,
      value: parsed.data.value,
      actorUserId: admin.id,
    });
    revalidatePath("/admin/settings");
    revalidatePath("/admin/pricing");
    return { ok: true, message: enServerText.settingSaved };
  } catch (err) {
    if (err instanceof ConfigError) return { ok: false, message: err.message };
    throw err;
  }
}

export async function clearConfigValueAction(key: string): Promise<ConfigActionResult> {
  const admin = await requirePlatformAdmin();

  const parsed = z.enum(EDITABLE_KEYS).safeParse(key);
  if (!parsed.success) return { ok: false, message: enServerText.settingNotValid };

  await clearConfigValue({ key: parsed.data as EditableKey, actorUserId: admin.id });
  revalidatePath("/admin/settings");
  revalidatePath("/admin/pricing");
  return { ok: true, message: enServerText.settingRestored };
}

/**
 * Saves the content policy.
 *
 * The rules arrive as JSON from the editor because a rule is a small structure,
 * not a flat field. It is parsed here and again in the domain; neither trusts
 * the other.
 */
export async function setContentPolicyAction(raw: string): Promise<ConfigActionResult> {
  const admin = await requirePlatformAdmin();

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { ok: false, message: enServerText.notJson };
  }

  const parsed = contentPolicySchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: issue ? enServerText.policyIssue(issue.path.join(".") || "policy", issue.message) : enServerText.policyNotValid,
    };
  }

  try {
    await setContentPolicy({ policy: parsed.data, actorUserId: admin.id });
    revalidatePath("/admin/abuse");
    return {
      ok: true,
      message: enServerText.policySaved(String(parsed.data.rules.length)),
    };
  } catch (err) {
    if (err instanceof ConfigError) return { ok: false, message: err.message };
    throw err;
  }
}

/** The promotional route: bulk quote only (the default), or normal sending with consent. */
export async function setPromotionalRouteAction(formData: FormData): Promise<ConfigActionResult> {
  const admin = await requirePlatformAdmin();

  const route = formData.get("route");
  if (route !== "INQUIRY" && route !== "SELF_SERVICE") {
    return { ok: false, message: enServerText.updateNotValid };
  }

  const enabled = route === "SELF_SERVICE";
  await setPromotionalSelfService({ enabled, actorUserId: admin.id });
  revalidatePath("/admin/settings");
  revalidatePath("/app/send");
  return {
    ok: true,
    message: enabled ? enServerText.promotionalRouteSelfService : enServerText.promotionalRouteInquiry,
  };
}
