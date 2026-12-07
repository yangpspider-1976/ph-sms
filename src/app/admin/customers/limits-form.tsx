"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { updateLimitsAction, type AdminResult } from "@/server/actions/admin";
import { Button, Input, Notice } from "@/components/ui";
import { useServerText, useT } from "@/i18n/client";
import { keepValuesOnSubmit } from "@/components/form-submit";

export function LimitsForm({
  organizationId,
  daily,
  monthly,
  dailyCredit,
  monthlyCredit,
  usingDefaults,
}: {
  organizationId: string;
  daily: number;
  monthly: number;
  dailyCredit: number | null;
  monthlyCredit: number | null;
  usingDefaults: boolean;
}) {
  const t = useT();
  const localizeServerText = useServerText();

  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function submit(formData: FormData) {
    startTransition(async () => {
      const outcome = await updateLimitsAction(formData);
      setResult(outcome);
      if (outcome.ok) router.refresh();
    });
  }

  return (
    <form action={submit} onSubmit={keepValuesOnSubmit(submit)} className="space-y-2">
      <input type="hidden" name="organizationId" value={organizationId} />

      <div className="flex flex-wrap items-end gap-3">
        <div className="w-[130px]">
          <label className="field-label" htmlFor={`daily-${organizationId}`}>
            {t.adminExtra.dailyLimit}
          </label>
          <Input
            id={`daily-${organizationId}`}
            name="daily"
            type="number"
            min={1}
            defaultValue={daily}
          />
        </div>
        <div className="w-[140px]">
          <label className="field-label" htmlFor={`monthly-${organizationId}`}>
            {t.adminExtra.monthlyLimit}
          </label>
          <Input
            id={`monthly-${organizationId}`}
            name="monthly"
            type="number"
            min={1}
            defaultValue={monthly}
          />
        </div>
        <label className="field-label">{t.adminExtra.dailyCredit}
          <Input name="dailyCredit" type="number" min={0} defaultValue={dailyCredit ?? ""} />
        </label>
        <label className="field-label">{t.adminExtra.monthlyCredit}
          <Input name="monthlyCredit" type="number" min={0} defaultValue={monthlyCredit ?? ""} />
        </label>
        <Button type="submit" variant="secondary" size="sm" className="py-2.5" disabled={pending}>
          {pending ? t.common.saving : t.adminExtra.updateLimits}
        </Button>
        {usingDefaults ? (
          <span className="pb-2 text-[12px] text-muted">{t.admin.customers.usingDefaults}</span>
        ) : null}
      </div>

      {result ? (
        <Notice
          tone={result.ok ? "success" : "danger"}
          title={result.ok ? t.adminExtra.updated : t.adminExtra.notUpdated}
        >
          {localizeServerText(result.message)}
        </Notice>
      ) : null}
    </form>
  );
}
