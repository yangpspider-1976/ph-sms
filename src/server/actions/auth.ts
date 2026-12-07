"use server";

import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { and, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/server/db";
import { mailSink, memberships, organizations, sessions, users, wallets } from "@/server/db/schema";
import {
  createSession,
  destroySession,
  getSessionUser,
  hashPassword,
  verifyPassword,
} from "@/server/auth/session";
import { ACTIVE_ORG_COOKIE } from "@/server/auth/context";
import { newToken, tokenLookup } from "@/server/security/crypto";
import { verificationTokens } from "@/server/db/schema";
import { recordAudit } from "@/server/audit";
import { sendMail } from "@/server/providers/mail";
import { demoFeaturesEnabled } from "@/server/env";
import {
  checkRateLimit,
  clearRateLimit,
  peekRateLimit,
  recordRateLimitFailure,
} from "@/server/security/rate-limit";
import { headers } from "next/headers";
import { enServerText } from "@/i18n/locales/en-server-text";
import { getDictionary, getLocale } from "@/i18n/server";
import { renderEmail } from "@/server/domain/email-templates";

export type ActionState = { error?: string; fieldErrors?: Record<string, string> } | null;

const loginSchema = z.object({
  email: z.string().email(enServerText.enterValidEmail),
  password: z.string().min(1, enServerText.enterPassword),
});

export async function loginAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = loginSchema.safeParse({
    email: String(formData.get("email") ?? "").trim(),
    password: String(formData.get("password") ?? ""),
  });
  if (!parsed.success) {
    return { fieldErrors: fieldErrorsOf(parsed.error) };
  }

  // Limited per address, and per client when the client can be identified, so
  // neither one account nor one attacker's connection can be hammered.
  //
  // Only FAILED attempts count. Counting a correct password against the limit
  // would lock out the person who signed in ten times today and do nothing at
  // all to the attacker, who is failing every time either way.
  const email = parsed.data.email.toLowerCase();
  const client = await clientKey();
  const subjects = [email, ...(client ? [client] : [])];
  for (const subject of subjects) {
    const limit = await peekRateLimit("login", subject);
    if (!limit.allowed) return { error: limit.message };
  }

  const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
  const user = rows[0];

  // Same message and roughly the same work either way: a wrong password and an
  // unknown address must not be distinguishable from the outside.
  const okPassword = user
    ? await verifyPassword(parsed.data.password, user.passwordHash)
    : await verifyPassword(parsed.data.password, "$2b$12$" + "x".repeat(53));

  if (!user || !okPassword || user.disabledAt) {
    for (const subject of subjects) {
      await recordRateLimitFailure("login", subject);
    }
    return { error: enServerText.loginMismatch };
  }

  // A correct password clears the counter, so ordinary typos never accumulate
  // towards a lockout once the person gets in.
  await clearRateLimit("login", email);

  await createSession(user.id);
  await recordAudit({
    action: "auth.login",
    actorUserId: user.id,
    actorKind: user.isPlatformAdmin ? "PLATFORM_ADMIN" : "USER",
    objectType: "user",
    objectId: user.id,
  });

  redirect(user.isPlatformAdmin ? "/admin" : "/app/dashboard");
}

const signupSchema = z.object({
  fullName: z.string().min(2, enServerText.enterYourName),
  email: z.string().email(enServerText.enterValidWorkEmail),
  password: z
    .string()
    .min(12, enServerText.passwordTooShort)
    .max(200, enServerText.passwordTooLong),
  company: z.string().min(2, enServerText.enterRegisteredName),
  registrationId: z.string().min(2, enServerText.enterRegistrationId),
  address: z.string().min(5, enServerText.enterBusinessAddress),
  industry: z.string().min(2, enServerText.enterIndustry),
  websiteUrl: z.string().optional(),
  expectedMonthlyMessages: z.coerce.number().int().positive().max(2_147_483_647, enServerText.enterVolume),
  intendedUsage: z.string().min(20, enServerText.describeIntendedUsage),
});

/**
 * Creates the user and their organization in PENDING_REVIEW. No sending is
 * possible until a platform admin approves the business and a sender identity
 * is approved.
 */
export async function signupAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = signupSchema.safeParse(Object.fromEntries(formData) as Record<string, string>);
  if (!parsed.success) return { fieldErrors: fieldErrorsOf(parsed.error) };

  const signupClient = await clientKey();
  if (signupClient) {
    const signupLimit = await checkRateLimit("signup", signupClient);
    if (!signupLimit.allowed) return { error: signupLimit.message };
  }

  const email = parsed.data.email.toLowerCase();
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (existing.length > 0) {
    return { error: enServerText.accountExists };
  }

  const passwordHash = await hashPassword(parsed.data.password);
  const { token, lookup } = newToken();
  const locale = await getLocale();

  await db.transaction(async (tx) => {
    const [org] = await tx
      .insert(organizations)
      .values({
        name: parsed.data.company,
        status: "PENDING_REVIEW",
        registrationId: parsed.data.registrationId,
        address: parsed.data.address,
        industry: parsed.data.industry,
        websiteUrl: parsed.data.websiteUrl || null,
        contactName: parsed.data.fullName,
        expectedMonthlyMessages: parsed.data.expectedMonthlyMessages,
        intendedUsage: parsed.data.intendedUsage,
      })
      .returning();

    const [user] = await tx
      .insert(users)
      .values({ email, passwordHash, fullName: parsed.data.fullName })
      .returning();

    await tx
      .insert(memberships)
      .values({ organizationId: org!.id, userId: user!.id, role: "OWNER" });
    await tx.insert(wallets).values({ organizationId: org!.id });

    await tx.insert(verificationTokens).values({
      id: lookup,
      kind: "EMAIL_VERIFY",
      userId: user!.id,
      email,
      expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24),
    });

    // Goes through the configured transport: the sink in mock mode, real SMTP
    // when one is set up. Nothing leaves the machine in mock mode.
    // In the language the person signed up in.
    await sendMail(
      {
        to: email,
        ...(await renderEmail("verify", locale, {}, tx)),
        link: `/verify-email?token=${token}`,
      },
      tx,
    );

    await recordAudit(
      {
        action: "organization.signup",
        organizationId: org!.id,
        actorUserId: user!.id,
        objectType: "organization",
        objectId: org!.id,
        metadata: { company: parsed.data.company },
      },
      tx,
    );
  });

  redirect("/verify-email?sent=1");
}

export async function requestPasswordReset(form: FormData): Promise<void> {
  const email = z.email().max(254).safeParse(String(form.get("email") ?? "").trim().toLowerCase());
  const client = await clientKey();
  if (email.success && (!client || (await checkRateLimit("reset", "ip:" + client)).allowed)
    && (await checkRateLimit("reset", "email:" + email.data)).allowed) {
    const t = await getDictionary();
    await db.transaction(async (tx) => {
      const [user] = await tx.select().from(users)
        .where(and(eq(users.email, email.data), isNull(users.disabledAt))).for("update");
      if (!user) return;
      const { token, lookup } = newToken();
      await tx.insert(verificationTokens).values({ id: lookup, email: user.email, userId: user.id,
        kind: "PASSWORD_RESET", expiresAt: new Date(Date.now() + 30 * 60_000) });
      await sendMail({ to: user.email, subject: t.auth.recovery.heading, body: t.auth.recovery.emailBody,
        link: `/reset-password?token=${token}` }, tx);
      await recordAudit({ action: "auth.reset_requested", actorKind: "SYSTEM", objectType: "user", objectId: user.id }, tx);
    }).catch(() => {
      // Preserve the same anonymous response if the mail transport is unavailable.
      console.error("Password recovery request could not be processed.");
    });
  }
  redirect("/reset-password?sent=1");
}

export async function resetPassword(form: FormData): Promise<void> {
  const token = String(form.get("token") ?? "");
  const password = String(form.get("password") ?? "");
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) redirect("/reset-password?invalid=1");
  if (password.length < 12 || password.length > 200) redirect(`/reset-password?token=${token}&short=1`);
  const lookup = tokenLookup(token);
  const changed = await db.transaction(async (tx) => {
    const [record] = await tx.select().from(verificationTokens)
      .where(and(eq(verificationTokens.id, lookup), eq(verificationTokens.kind, "PASSWORD_RESET")));
    if (!record?.userId || record.consumedAt || record.expiresAt <= new Date()) return false;
    const [user] = await tx.select().from(users).where(and(eq(users.id, record.userId),
      eq(users.email, record.email), isNull(users.disabledAt))).for("update");
    if (!user) return false;
    const claimed = await tx.update(verificationTokens).set({ consumedAt: new Date() })
      .where(and(eq(verificationTokens.id, lookup), isNull(verificationTokens.consumedAt),
        gt(verificationTokens.expiresAt, new Date()))).returning({ id: verificationTokens.id });
    if (!claimed.length) return false;
    await tx.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, user.id));
    await tx.delete(sessions).where(eq(sessions.userId, user.id));
    await tx.delete(verificationTokens).where(and(eq(verificationTokens.userId, user.id),
      eq(verificationTokens.kind, "PASSWORD_RESET")));
    await recordAudit({ action: "auth.password_reset", actorUserId: user.id, objectType: "user", objectId: user.id }, tx);
    return true;
  });
  redirect(changed ? "/login" : "/reset-password?invalid=1");
}

/** Ends the session server-side — the row is deleted, not just the cookie. */
export async function logoutAction(): Promise<void> {
  const user = await getSessionUser();
  await destroySession();
  if (user) {
    await recordAudit({
      action: "auth.logout",
      actorUserId: user.id,
      actorKind: user.isPlatformAdmin ? "PLATFORM_ADMIN" : "USER",
      objectType: "user",
      objectId: user.id,
    });
  }
  redirect("/login");
}

/** Consumes an emailed verification token. Single use, time limited. */
export async function verifyEmailAction(token: string): Promise<{ ok: boolean; message: string }> {
  const { tokenLookup } = await import("@/server/security/crypto");
  const lookup = tokenLookup(token);

  const rows = await db
    .select()
    .from(verificationTokens)
    .where(and(eq(verificationTokens.id, lookup), eq(verificationTokens.kind, "EMAIL_VERIFY")))
    .limit(1);
  const record = rows[0];

  if (!record || record.consumedAt || record.expiresAt < new Date()) {
    return {
      ok: false,
      message: enServerText.verificationLinkExpired,
    };
  }

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.id, record.userId!));
    await tx
      .update(verificationTokens)
      .set({ consumedAt: new Date() })
      .where(eq(verificationTokens.id, lookup));
    await recordAudit(
      { action: "auth.email_verified", actorUserId: record.userId, objectType: "user" },
      tx,
    );
  });

  return { ok: true, message: enServerText.emailVerified };
}

/** Switches the active organization, but only to one the user belongs to. */
export async function switchOrganizationAction(organizationId: string): Promise<void> {
  const { currentContext } = await import("@/server/auth/context");
  const ctx = await currentContext();
  if (!ctx) redirect("/login");
  if (!ctx.memberships.some((m) => m.organizationId === organizationId)) {
    // Not a member: ignore rather than switch.
    redirect("/app/dashboard");
  }
  const store = await cookies();
  store.set(ACTIVE_ORG_COOKIE, organizationId, { httpOnly: true, sameSite: "lax", path: "/" });
  redirect("/app/dashboard");
}

/** Demo-only shortcut used by the seeded logins panel. Never available in LIVE. */
export async function demoLoginAction(email: string): Promise<void> {
  if (!demoFeaturesEnabled()) redirect("/login");
  const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
  const user = rows[0];
  if (!user) redirect("/login");
  await createSession(user.id);
  redirect(user.isPlatformAdmin ? "/admin" : "/app/dashboard");
}

/**
 * Identifies the caller for rate limiting, or null when it cannot.
 *
 * Returns null rather than a shared placeholder on purpose. Bucketing every
 * unidentifiable request under one key does not limit per client — it limits
 * the whole platform, so ten failed sign-ins anywhere would lock out everyone.
 * A deployment that wants this limit has to pass `x-forwarded-for` from its
 * proxy; without it the per-account limit below still applies, which is the one
 * that actually defends a specific account.
 */
async function clientKey(): Promise<string | null> {
  const hdrs = await headers();
  const forwarded = hdrs.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded && forwarded.length > 0 ? forwarded : null;
}

function fieldErrorsOf(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "form");
    out[key] ??= issue.message;
  }
  return out;
}
