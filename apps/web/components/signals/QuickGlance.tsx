"use client";

import { useEffect, useState } from "react";
import type { Signal, SignalDetail } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { useData } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";

/**
 * Quick Glance (UAT pass 1): a Xaviour-native detail view for a Live Now item.
 * The original Gmail/Calendar source is fetched ON DEMAND when opened and held
 * only in this component's state — nothing is ingested. OTP codes still go
 * through revealOtpCode (Class 1), never through this detail payload.
 */
export function QuickGlance({ signal, compact = false }: { signal: Signal; compact?: boolean }) {
  const data = useData();
  const { t, fmt } = useT();
  const g = t.signals.glance;
  const [detail, setDetail] = useState<SignalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setError(null);
    data
      .getSignalDetail(signal.signalId)
      .then((d) => alive && setDetail(d))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : g.loadFailed));
    return () => {
      alive = false;
    };
  }, [data, signal.signalId, g]);

  return (
    <div className={compact ? "grid gap-3" : "grid gap-4"}>
      {/* compact = hosted inside the Live Now flyout, whose header already names the item. */}
      {!compact && (
        <div className="rounded-[18px] border border-line bg-white p-4">
          <div className="text-[9.5px] font-[760] uppercase tracking-[.1em] text-blue">{signal.typeLabel}</div>
          <h3 className="mb-0 mt-2 text-[20px] tracking-[-.03em]">{detail?.subject ?? signal.title}</h3>
          <p className="mb-0 mt-1 text-[12px] text-muted">{detail ? `${detail.from} · ${new Date(detail.receivedAt).toLocaleString(fmt, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : signal.meta}</p>
        </div>
      )}
      {compact && detail && <p className="mb-0 text-[11.5px] text-muted">{detail.from} · {new Date(detail.receivedAt).toLocaleString(fmt, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</p>}

      {!detail && !error && <p className="mb-0 text-[12.5px] text-muted">{g.fetching}</p>}
      {error && <p className="mb-0 rounded-2xl border border-line bg-paper-2 p-3 text-[12.5px] text-red">{error}</p>}

      {detail && (
        <>
          {detail.facts.length > 0 && (
            <div className="grid grid-cols-2 gap-[10px] max-[600px]:grid-cols-1">
              {detail.facts.map((f) => (
                <div key={f.label} className="rounded-[15px] border border-line bg-paper-2 p-3">
                  <span className="block text-[9px] font-[740] uppercase tracking-[.08em] text-faint">{f.label}</span>
                  <strong className="mt-[6px] block text-[13px] leading-[1.35]">{f.value}</strong>
                </div>
              ))}
            </div>
          )}
          {detail.excerpt && (
            <p className="mb-0 rounded-[15px] border border-line bg-white p-3 text-[12.5px] leading-[1.55] text-ink-2">{detail.excerpt}{detail.excerpt.length >= 320 ? "…" : ""}</p>
          )}
          {detail.links.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {detail.links.map((l) => (
                <a key={l.url} href={l.url} target="_blank" rel="noreferrer" className="h-9 rounded-xl border border-line bg-white px-3 text-[12px] font-[650] leading-9 text-blue no-underline">
                  {l.label} ↗
                </a>
              ))}
            </div>
          )}
          <div className="flex items-center gap-2 border-t border-line pt-4">
            <a href={detail.openOriginalUrl} target="_blank" rel="noreferrer" className="h-[40px] rounded-[13px] border border-line bg-white px-4 text-[12px] font-[660] leading-[40px] text-ink-2 no-underline">
              {g.openOriginal}
            </a>
            <button
              type="button"
              onClick={() => { void navigator.clipboard.writeText(detail.facts.map((f) => `${f.label}: ${f.value}`).join("\n")); toast(g.detailsCopied); }}
              className="h-[40px] rounded-[13px] border-0 bg-[rgba(14,16,20,.045)] px-4 text-[12px] font-[650] text-muted"
            >
              {g.copyDetails}
            </button>
          </div>
          <p className="mb-0 text-[10.5px] text-faint">{g.onDemand}</p>
        </>
      )}
    </div>
  );
}
