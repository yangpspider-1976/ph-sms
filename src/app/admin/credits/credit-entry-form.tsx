"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT, useServerText } from "@/i18n/client";
import { Button, Input, Select } from "@/components/ui";
import { recordCreditAction } from "@/server/actions/admin";

export function CreditEntryForm({ organizations }: { organizations: { id: string; name: string }[] }) {
  const t = useT();
  const localize = useServerText();
  const router = useRouter();
  const [review, setReview] = useState<FormData | null>(null);
  const [feedback, setFeedback] = useState("");
  const [pending, start] = useTransition();
  function confirm() {
    if (!review) return;
    start(async () => {
      const result = await recordCreditAction(review);
      setFeedback(localize(result.message));
      if (result.ok) { setReview(null); router.refresh(); }
    });
  }
  return <form className="mt-3 space-y-3" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    form.set("key", crypto.randomUUID());
    setFeedback(""); setReview(form);
  }}>
    <fieldset disabled={Boolean(review)} className="grid gap-2 sm:grid-cols-2">
      <label className="field-label">{t.admin.colOrganization}
        <Select name="organizationId" required defaultValue=""><option value=""></option>
          {organizations.map(org => <option value={org.id} key={org.id}>{org.name}</option>)}
        </Select>
      </label>
      <label className="field-label">{t.admin.credits.adjustmentsTitle}
        <Select name="type">{(["ADJUSTMENT", "PROMOTION", "EXPIRY"] as const).map(type =>
          <option key={type} value={type}>{t.status.ledger[type]}</option>)}</Select>
      </label>
      <label className="field-label">{t.adminExtra.signedCredit}<Input type="number" name="amount" required /></label>
      <label className="field-label">{t.admin.colReason}<Input name="reason" maxLength={300} required /></label>
    </fieldset>
    {review ? <div className="flex gap-2">
      <Button type="button" disabled={pending} onClick={confirm}>{t.adminExtra.confirmEntry}</Button>
      <Button type="button" variant="ghost" disabled={pending} onClick={() => setReview(null)}>{t.common.cancel}</Button>
    </div> : <Button type="submit">{t.send.stepReview}</Button>}
    {feedback ? <p role="status">{feedback}</p> : null}
  </form>;
}
