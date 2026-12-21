import type { NextResponse } from "next/server";
import { authorize } from "@/server/auth/context";
import { openSenderDocument } from "@/server/domain/sender-documents";
import { checkRateLimit } from "@/server/security/rate-limit";
import { downloadRefused, showDocument } from "@/server/download-response";
import { isUuid } from "@/server/uuid";
import { getI18n } from "@/i18n/server";
import { localizeServerText } from "@/i18n/server-text";
import { enServerText } from "@/i18n/locales/en-server-text";

/**
 * A paper this business attached to one of its sender ID applications. Only the
 * roles that apply for a sender may open it, not everyone who can see the list.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ documentId: string }> },
): Promise<NextResponse> {
  const { documentId } = await params;
  const { t, tag } = await getI18n();
  const refuse = (status: number, message: string, supportRef?: string) =>
    downloadRefused({
      request,
      status,
      message: localizeServerText(message, t),
      t,
      tag,
      supportRef,
      fallback: "/app/settings/senders",
    });

  const auth = await authorize("sender.apply");
  if (!auth.ok) {
    return refuse(
      auth.error.code === "NOT_AUTHENTICATED" ? 401 : 403,
      auth.error.message,
      auth.error.supportRef,
    );
  }

  const { organizationId } = auth.ctx.org;
  const limit = await checkRateLimit("document-view", organizationId);
  if (!limit.allowed) return refuse(429, limit.message);

  const document = isUuid(documentId)
    ? await openSenderDocument(documentId, {
        kind: "BUSINESS",
        organizationId,
        userId: auth.ctx.user.id,
      })
    : null;
  return document ? showDocument(document) : refuse(404, enServerText.documentGone);
}
