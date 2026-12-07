"use client";

import { Button } from "@/components/ui";
import { useT } from "@/i18n/client";

export default function PageError({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useT();
  const digest = error && typeof error === "object" && "digest" in error ? error.digest : null;
  return <main className="mx-auto max-w-xl space-y-4 p-6">
    <h1 className="text-xl font-bold">{t.common.unexpectedError}</h1>
    {typeof digest === "string" && <p>{t.components.supportReference(digest)}</p>}
    <Button onClick={retry}>{t.common.retryPage}</Button>
  </main>;
}
