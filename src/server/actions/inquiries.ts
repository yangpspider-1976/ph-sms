"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { db } from "@/server/db";
import { inquiries } from "@/server/db/schema";
import { recordAudit } from "@/server/audit";
import { checkRateLimit } from "@/server/security/rate-limit";
import { enServerText } from "@/i18n/locales/en-server-text";
import { getLocale } from "@/i18n/server";

/**
 * Public bulk inquiry.
 *
 * This is the route for high-volume and promotional sending, which is not
 * self-service. The form deliberately does NOT accept a recipient list: there
 * is no reason to collect other people's phone numbers before there is even an
 * agreement in place.
 */

export type InquiryResult =
  | { ok: true; message: string }
  | { ok: false; message: string; fieldErrors?: Record<string, string> };

const schema = z.object({
  company: z.string().min(2, enServerText.enterBusinessName).max(200),
  contactName: z.string().min(2, enServerText.enterContactName).max(200),
  contactEmail: z.string().email(enServerText.enterValidEmail),
  contactPhone: z.string().max(40).optional(),
  monthlyForecast: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().positive().max(2_147_483_647).optional()),
  estimatedVolume: z.coerce
    .number()
    .int()
    .positive(enServerText.enterVolume)
    .max(100_000_000),
  frequency: z.string().min(1, enServerText.howOften).max(100),
  purpose: z.enum(["INFORMATIONAL", "PROMOTIONAL"]),
  audience: z.string().min(10, enServerText.describeAudience).max(1000),
  preferredDate: z.string().max(40).optional(),
  sampleMessage: z.string().min(10, enServerText.pasteExample).max(1000),
  senderNeeds: z.string().max(200).optional(),
  consentSource: z.string().min(3, enServerText.consentHow).max(500),
  // Honeypot: a real person leaves this empty.
  website: z.string().max(0).optional(),
});

export async function submitInquiryAction(formData: FormData): Promise<InquiryResult> {
  const raw = Object.fromEntries(formData) as Record<string, string>;
  const parsed = schema.safeParse(raw);

  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      fieldErrors[key] ??= issue.message;
    }
    return { ok: false, message: enServerText.checkHighlighted, fieldErrors };
  }

  // Silently accept a honeypot submission so a bot learns nothing.
  if (parsed.data.website) {
    return { ok: true, message: enServerText.inquiryThanks };
  }

  const hdrs = await headers();
  const ip = hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  // Per sender, not global: one busy afternoon must not close the form to
  // everybody else. When the client cannot be identified the limit is skipped
  // rather than applied to a shared bucket, because a shared bucket would let
  // five submissions close the form for every visitor. The honeypot and the
  // validation still apply.
  if (ip) {
    const limit = await checkRateLimit("inquiry", ip);
    if (!limit.allowed) return { ok: false, message: limit.message };
  }

  await db.transaction(async (tx) => {
    await tx.insert(inquiries).values({
      company: parsed.data.company,
      contactName: parsed.data.contactName,
      contactEmail: parsed.data.contactEmail.toLowerCase(),
      contactPhone: parsed.data.contactPhone || null,
      monthlyForecast: parsed.data.monthlyForecast,
      estimatedVolume: parsed.data.estimatedVolume,
      frequency: parsed.data.frequency,
      purpose: parsed.data.purpose,
      audience: parsed.data.audience,
      preferredDate: parsed.data.preferredDate || null,
      sampleMessage: parsed.data.sampleMessage,
      senderNeeds: parsed.data.senderNeeds || null,
      consentSource: parsed.data.consentSource,
      status: "NEW",
      // The emails about this inquiry are written in the language it was sent in.
      locale: await getLocale(),
    });

    await recordAudit(
      {
        action: "inquiry.submitted",
        actorKind: "SYSTEM",
        objectType: "inquiry",
        metadata: {
          company: parsed.data.company,
          volume: parsed.data.estimatedVolume,
          purpose: parsed.data.purpose,
          ip: ip ?? "unknown",
        },
      },
      tx,
    );
  });

  // No outbound email is sent in demo mode; an operator picks this up in the
  // admin console.
  return {
    ok: true,
    message: enServerText.inquiryReceived,
  };
}
