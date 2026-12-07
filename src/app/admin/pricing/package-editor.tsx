"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveCatalogAction } from "@/server/actions/app-config";
import { Button, Card, Textarea } from "@/components/ui";
import { useT } from "@/i18n/client";

export function PackageEditor({ version, initial }: { version: number; initial: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const [value, setValue] = useState(initial);
  return <Card className="my-5 p-5">
    <form onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      start(async () => {
        const result = await saveCatalogAction(form);
        setMessage(result.message);
        router.refresh();
      });
    }}>
      <label className="card-title" htmlFor="packages">{t.adminPricing.catalog}</label>
      <p className="my-2 text-sm">{t.adminPricing.instructions}</p>
      <input type="hidden" name="version" value={version} />
      <Textarea id="packages" name="packages" rows={12} value={value} onChange={e => setValue(e.target.value)} />
      <Button type="submit" disabled={pending}>{t.common.save}</Button>
      <p role="status">{message}</p>
    </form>
  </Card>;
}
