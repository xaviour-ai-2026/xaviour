"use client";

import { useEffect, useRef, useState } from "react";
import type { Signal } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { useData } from "@/lib/data/useData";
import type { Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { QuickGlance } from "./QuickGlance";
import { expiryLabel, type LiveSignal } from "./liveModel";

const REMASK_MS = 4000;

type Props = {
  live: LiveSignal;
  /** Sibling signal in the same trip group, for the grouping line. */
  tripSibling?: Signal;
  onClose: () => void;
};

/**
 * Per-signal flyout (.live-pop in the lock) — clicking a rail icon lands here.
 * This IS the Quick Glance surface: header → kind-specific block (masked code
 * for OTP; booking/flight/event line otherwise) → the on-demand Quick Glance
 * detail (facts, excerpt, links, Open original). The same body can later be
 * hosted in a mobile sheet unchanged.
 */
export function SignalFlyout({ live, tripSibling, onClose }: Props) {
  const { t } = useT();
  const f = t.signals.flyout;
  const signal = live.signal;
  return (
    <div className="p-[20px_21px_21px]">
      <div className="flex items-start justify-between gap-[15px]">
        <div>
          <div className="text-[9.5px] font-[760] uppercase tracking-[.1em] text-blue">{signal.kind === "event" ? eventEyebrow(signal.startsAt, t) : signal.typeLabel}</div>
          <h3 className="mb-0 mt-3 text-[23px] tracking-[-.035em]">{signal.title}</h3>
          <p className="mb-0 mt-[6px] text-[12.5px] leading-[1.5] text-muted">{signal.meta}</p>
        </div>
        <button type="button" aria-label={f.close} onClick={onClose} className="grid h-8 w-8 shrink-0 place-items-center rounded-[11px] border-0 bg-[rgba(14,16,20,.045)] text-muted">
          <svg viewBox="0 0 24 24" className="h-[14px] w-[14px] fill-none stroke-current stroke-2"><path d="m7 7 10 10M17 7 7 17" /></svg>
        </button>
      </div>

      <div className="mt-[18px]">
        {signal.kind === "otp" && <OtpContent key={signal.signalId} signalId={signal.signalId} note={signal.note} expiresAt={live.expiresAt} />}
        {signal.kind === "flight" && <Line icon={signal.icon} iconCls="bg-blue-soft" heading={`${signal.carrier} ${signal.flightNumber}`} sub={signal.detail} />}
        {signal.kind === "reservation" && <Line icon={signal.icon} iconCls="bg-amber-soft" heading={signal.venue} sub={signal.detail} />}
        {signal.kind === "event" && <Line icon={signal.icon} iconCls="bg-blue-soft" heading={signal.location || f.noLocation} sub={signal.detail} />}
        {signal.kind === "delivery" && <Line icon={signal.icon} iconCls="bg-amber-soft" heading={signal.windowLabel} sub={signal.detail} />}
        {signal.kind === "renewal" && <Line icon={signal.icon} iconCls="bg-violet-soft" heading={`${signal.merchant} · ${signal.whatLabel}`} sub={signal.detail} />}
        {tripSibling && (
          <p className="mb-0 mt-[13px] text-[11px] leading-[1.45] text-muted"><b className="font-[650]">{f.sameTrip}</b> {tripSibling.title}.</p>
        )}
        {signal.kind !== "otp" && (
          <div className="mt-4 max-h-[46vh] overflow-y-auto">
            <QuickGlance signal={signal} compact />
          </div>
        )}
        {signal.kind !== "otp" && <p className="mb-0 mt-[9px] text-[10.5px] leading-[1.45] text-faint">{signal.note}</p>}
      </div>
    </div>
  );
}

/**
 * Class 1 discipline: the code is fetched transiently via revealOtpCode at
 * click time, lives ONLY in this component's local state, auto-remasks after
 * 4s, and is cleared on unmount. Never stored, drilled, or logged. Expiry is
 * shown; the model removes the whole item once expired.
 */
function OtpContent({ signalId, note, expiresAt }: { signalId: string; note: string; expiresAt: number | undefined }) {
  const data = useData();
  const { t, fmt } = useT();
  const f = t.signals.flyout;
  const [code, setCode] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // Only a real code goes into the code slot / clipboard; anything else is a message, not a code.
  const fetchCode = async (): Promise<string | null> => {
    try {
      const value = await data.revealOtpCode(signalId);
      if (!/^[\d\s-]{4,}$/.test(value)) { toast(f.noCode); return null; }
      return value;
    } catch { toast(f.codeFailed); return null; }
  };
  const reveal = async () => {
    if (code) { setCode(null); return; }
    const value = await fetchCode();
    if (!value) return;
    setCode(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCode(null), REMASK_MS);
  };
  const copy = async () => {
    const value = code ?? (await fetchCode());
    if (!value) return;
    await navigator.clipboard.writeText(value.replace(/\s/g, ""));
    toast(f.codeCopied);
  };

  return (
    <>
      <div className="flex h-[74px] items-center justify-between rounded-[20px] border border-[rgba(18,133,93,.22)] bg-green-soft px-[17px] text-green">
        <span className="text-2xl font-[730] tracking-[.26em]" aria-live="polite">{code ?? "••• •••"}</span>
        <div className="flex gap-2">
          <button type="button" title={code ? f.hide : f.reveal} aria-label={code ? f.hideCode : f.revealCode} onClick={() => void reveal()} className="grid h-9 w-9 place-items-center rounded-xl border-0 bg-white/72 text-inherit">
            <svg viewBox="0 0 24 24" className="h-4 w-4 fill-none stroke-current stroke-[1.8]"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" /><circle cx="12" cy="12" r="3" /></svg>
          </button>
          <button type="button" title={f.copy} aria-label={f.copyCode} onClick={() => void copy()} className="grid h-9 w-9 place-items-center rounded-xl border-0 bg-white/72 text-inherit">
            <svg viewBox="0 0 24 24" className="h-4 w-4 fill-none stroke-current stroke-[1.8]"><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></svg>
          </button>
        </div>
      </div>
      <p className="mb-0 mt-[10px] text-[11px] font-[650] text-muted">{expiryLabel(expiresAt, now, t, fmt)}</p>
      <p className="mb-0 mt-[6px] text-[10.5px] leading-[1.45] text-faint">{note} {f.otpNote}</p>
    </>
  );
}

/** Event eyebrow computed at render (the snapshot's label would go stale between syncs). */
function eventEyebrow(startsAt: string, t: Dict): string {
  const mins = Math.round((Date.parse(startsAt) - Date.now()) / 60e3);
  return mins <= 0 ? t.signals.flyout.happeningNow : t.signals.flyout.calendarIn(mins);
}

function Line({ icon, iconCls, heading, sub }: { icon: string; iconCls: string; heading: string; sub: string }) {
  return (
    <div className="flex items-center gap-3 rounded-[18px] border border-line bg-white p-[14px]">
      <div className={`grid h-11 w-11 place-items-center rounded-[15px] text-[21px] ${iconCls}`}>{icon}</div>
      <div className="min-w-0"><strong className="block truncate text-[13px]">{heading}</strong><span className="mt-[3px] block text-[11px] text-muted">{sub}</span></div>
    </div>
  );
}
