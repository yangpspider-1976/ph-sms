import type { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/server/auth/context";
import { openSenderDocument } from "@/server/domain/sender-documents";
import { checkRateLimit } from "@/server/security/rate-limit";
import { downloadRefused, showDocument } from "@/server/download-response";
import { isUuid } from "@/server/uuid";
import { getI18n } from "@/i18n/server";
import { localizeServerText } from "@/i18n/server-text";
import { enServerText } from "@/i18n/locales/en-server-text";

/**
 * A paper attached to any business's sender ID application, for its review.
 * Platform admins only: anyone else is sent away by requirePlatformAdmin, as
 * from every admin page.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ documentId: string }> },
): Promise<NextResponse> {
  const admin = await requirePlatformAdmin();
  const { documentId } = await params;
  const { t, tag } = await getI18n();
  const refuse = (status: number, message: string) =>
    downloadRefused({
      request,
      status,
      message: localizeServerText(message, t),
      t,
      tag,
      fallback: "/admin/senders",
    });

  const limit = await checkRateLimit("document-view", `admin:${admin.id}`);
  if (!limit.allowed) return refuse(429, limit.message);

  const document = isUuid(documentId)
    ? await openSenderDocument(documentId, { kind: "PLATFORM_ADMIN", userId: admin.id })
    : null;
  return document ? showDocument(document) : refuse(404, enServerText.documentGone);
}
