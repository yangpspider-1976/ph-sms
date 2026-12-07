"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Input } from "@/components/ui";
import { useServerText, useT } from "@/i18n/client";
import { operateCampaignAction } from "@/server/actions/admin";

export function CampaignOperations({ id, status }: { id: string; status: string }) {
  const t = useT();
  const translate = useServerText();
  const router = useRouter();
  const [note, setNote] = useState("");
  const [result, setResult] = useState("");
  const [pending, start] = useTransition();
  function act(operation: "approve" | "reject" | "stop" | "note") {
    start(async () => {
      const reply = await operateCampaignAction(id, operation, note);
      setResult(translate(reply.message));
      if (reply.ok) { setNote(""); router.refresh(); }
    });
  }
  const disabled = pending || !note.trim();
  return <div className="my-4 space-y-3">
    <label className="field-label">{t.adminExtra.incidentNote}
      <Input value={note} maxLength={300} onChange={e => setNote(e.target.value)} />
    </label>
    <div className="flex flex-wrap gap-2">
      <Button disabled={disabled} onClick={() => act("note")}>{t.adminExtra.addNote}</Button>
      {status === "PENDING_APPROVAL" ? <>
        <Button disabled={disabled} onClick={() => act("approve")}>{t.approvals.approve}</Button>
        <Button disabled={disabled} onClick={() => act("reject")}>{t.approvals.reject}</Button>
      </> : null}
      {["SCHEDULED", "QUEUED", "PROCESSING", "PAUSED_REVIEW"].includes(status) ?
        <Button variant="danger" disabled={disabled} onClick={() => act("stop")}>{t.campaignDetail.stopCampaign}</Button> : null}
    </div>
    {result ? <p role="status">{result}</p> : null}
  </div>;
}
