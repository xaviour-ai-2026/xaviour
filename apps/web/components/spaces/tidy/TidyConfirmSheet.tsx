"use client";

import { useState } from "react";
import type { TidyPlan } from "@xaviour/core/schemas";
import { useT } from "@/lib/i18n/client";

type Props = {
  plan: TidyPlan;
  onCancel: () => void;
  /** Resolves when the job has been created; the sheet closes itself. */
  onConfirm: () => Promise<void>;
};

/**
 * The ONE confirmation of Tidy V2 — calm, short, honest. Rendered inside the
 * app-level Sheet (root host, never clipped by the space track). No technical
 * words: no batches, gates or confidence scores.
 */
export function TidyConfirmSheet({ plan, onCancel, onConfirm }: Props) {
  const [busy, setBusy] = useState(false);
  const { t, fmt } = useT();
  const c = t.tidy.confirm;
  const n = (v: number) => v.toLocaleString(fmt);
  const [error, setError] = useState<string | null>(null);
  const ready = plan.safeToTidy;

  const confirm = async () => {
    setBusy(true); setError(null);
    try { await onConfirm(); setBusy(false); } catch (e) { setError(e instanceof Error ? e.message : c.startFailed); setBusy(false); }
  };

  return (
    <div>
      <p className="mb-0 text-[14px] leading-[1.6] text-ink-2">
        {c.body}
      </p>

      <div className="mt-5 grid gap-[6px] rounded-[16px] border border-line bg-paper-2 p-3 text-[12.5px] text-ink-2">
        <span><b className="font-[690]">{n(ready)}</b>{c.ready}</span>
        <span><b className="font-[690]">{n(plan.protectedGroups.reduce((a, g) => a + g.count, 0))}</b>{c.protected}</span>
        <span>{c.oneConfirmation}</span>
      </div>

      {error && <p className="mb-0 mt-3 text-[12px] text-amber">{error}</p>}

      <div className="mt-6 flex items-center gap-[10px]">
        <button type="button" onClick={onCancel} disabled={busy} className="h-[42px] rounded-[13px] border border-line bg-white px-4 text-[12px] font-[650] text-muted disabled:opacity-60">
          {t.common.actions.cancel}
        </button>
        <button type="button" onClick={() => void confirm()} disabled={busy || ready === 0} className="h-[42px] rounded-[13px] border-0 bg-ink px-4 text-[12.5px] font-[680] text-white disabled:opacity-60">
          {busy ? c.starting : c.clean}
        </button>
      </div>
      <p className="mb-0 mt-3 text-[11px] text-faint">{c.footer}</p>
    </div>
  );
}
