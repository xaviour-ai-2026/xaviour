"use client";

import { useEffect, useState } from "react";
import type { Decision, DecisionDetail } from "@xaviour/core/schemas";
import { useData } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";
import { DraftPanel } from "./DraftPanel";

export type FocusMode = "brief" | "thread" | "draft" | "original";

type Props = {
  decision: Decision;
  mode: FocusMode;
  onMode: (m: FocusMode) => void;
  onClose: () => void;
  onAct: (which: "primary" | "secondary") => void;
  /** A "More" option (existing lifecycle key) chosen from the Brief. */
  onAlt: (key: string, label: string) => void;
};

/**
 * Focus view (v7): one surface, four quiet modes — Brief · Thread · Draft ·
 * Original — opened over the deck; closing returns to the exact same card.
 * Thread and Original are fetched on demand (never stored). Draft prepares a
 * reply on demand — Edit / ask Xaviour to change it — and DraftPanel owns the
 * confirmed Save-to-Gmail / Send path (explicit SEND_EMAIL confirmation).
 */
export function FocusView({ decision: d, mode, onMode, onClose, onAct, onAlt }: Props) {
  const data = useData();
  const { t, fmt, language } = useT();
  const f = t.today.focus;
  const [detail, setDetail] = useState<DecisionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openMsg, setOpenMsg] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null); setError(null);
    data.getDecisionDetail(d.decisionId).then((x) => alive && setDetail(x)).catch((e: unknown) => alive && setError(e instanceof Error ? e.message : f.couldNotLoad));
    return () => { alive = false; };
  }, [data, d.decisionId, f]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Draft tab: reply cards only, gated by replyDisposition — reply_needed (prepared on open) and
  // uncertain (explicit "Write a reply" click). waiting / no_reply_needed: no tab, no model call.
  const dispo = d.replyDisposition?.disposition ?? "reply_needed";
  const draftable = d.decisionId.startsWith("d-") && (dispo === "reply_needed" || dispo === "uncertain");
  const modes: [FocusMode, string][] = [["brief", f.modes.brief], ["thread", f.modes.thread], ...(draftable ? ([["draft", f.modes.draft]] as [FocusMode, string][]) : []), ["original", f.modes.original]];
  const gmail = detail?.openInGmailUrl ?? `https://mail.google.com/mail/u/0/#all/${d.sourceRef.providerConversationId}`;
  const when = (iso: string) => new Date(iso).toLocaleString(fmt, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  return (
    <div data-focus-open className="fixed inset-0 z-[70] flex items-center justify-center p-6 max-[640px]:items-end max-[640px]:p-0" role="dialog" aria-modal="true" aria-label={f.ariaLabel}>
      <div className="absolute inset-0 bg-[rgba(247,246,243,.6)] backdrop-blur-[14px] backdrop-saturate-[1.4]" onClick={onClose} />
      <div className="relative flex max-h-[calc(100vh-48px)] w-full max-w-[680px] flex-col rounded-[22px] border border-[rgba(0,0,0,.035)] bg-white shadow-[0_2px_8px_rgba(20,20,30,.08),0_40px_100px_rgba(20,20,30,.2)] max-[640px]:max-h-[92vh] max-[640px]:rounded-b-none">
        <div className="flex items-center gap-[13px] px-[26px] pt-[22px]">
          <div className="grid h-10 w-10 flex-none place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[15px] font-[600] text-white">{d.person.initials}</div>
          <div className="min-w-0 flex-1"><b className="block truncate text-[15px] font-[600]">{d.person.name}</b><span className="block truncate text-[12.5px] text-muted">{[d.company, d.kicker, when(d.sourceRef.receivedAt)].filter(Boolean).join(" · ")}</span></div>
          <button type="button" onClick={onClose} aria-label={t.common.actions.close} className="grid h-8 w-8 place-items-center rounded-full bg-[rgba(0,0,0,.04)] text-muted hover:bg-[rgba(0,0,0,.08)] hover:text-ink"><svg viewBox="0 0 24 24" className="h-[13px] w-[13px] fill-none stroke-current stroke-[2.4]"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
        </div>
        <div className="mx-[26px] mt-[18px] inline-flex self-start gap-[2px] rounded-[11px] bg-[rgba(0,0,0,.045)] p-[3px]" role="tablist">
          {modes.map(([m, l]) => (
            <button key={m} role="tab" type="button" onClick={() => onMode(m)} className={`h-7 rounded-[9px] px-[13px] text-[13px] transition-all ${mode === m ? "bg-white font-[500] text-ink shadow-[0_1px_3px_rgba(0,0,0,.08)]" : "text-muted"}`}>{l}</button>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-[26px] pb-[6px] pt-5 text-[14.5px] leading-[1.6] text-ink-2">
          {mode === "brief" && (
            <>
              <p className="mb-3 text-[16px] leading-[1.5] text-ink">{d.lead ?? d.headline} {d.context ?? d.narrative}</p>
              <p className="mb-3 text-[14px]"><b className="text-ink">{f.recommends}</b> {d.recommendedAction.title}</p>
              {(d.facts ?? []).length > 0 && (
                <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-5 gap-y-[7px] border-t border-line pt-[14px] text-[13.5px]">
                  {(d.facts ?? []).map((f) => (<span key={f.label} className="contents"><dt className="text-muted">{f.label}</dt><dd className="m-0 text-ink">{f.value}</dd></span>))}
                </dl>
              )}
              {/* Quiet "More": related evidence links (reconciliation) + the remaining lifecycle options. */}
              {((d.related ?? []).length > 0 || d.alternatives.length > 0) && (
                <div className="mt-[14px] flex flex-wrap items-center gap-x-[14px] gap-y-[6px] border-t border-line pt-[12px] text-[13px]">
                  {(d.related ?? []).map((r) => (
                    <a key={r.providerMessageId} href={`https://mail.google.com/mail/u/0/#all/${r.providerConversationId}`} target="_blank" rel="noreferrer" title={`${r.subject} · ${when(r.receivedAt)}`} className="text-blue no-underline hover:underline">{r.label} ↗</a>
                  ))}
                  {d.alternatives.map((a) => (
                    <button key={a.key + a.title} type="button" title={a.detail} onClick={() => onAlt(a.key, a.title)} className="text-muted hover:text-ink">{a.title}</button>
                  ))}
                </div>
              )}
            </>
          )}
          {mode === "thread" && (
            <div className="flex flex-col gap-[2px]">
              {!detail && !error && <p className="text-muted">{f.loadingThread}</p>}
              {error && <p className="text-red">{error}</p>}
              {detail && detail.thread.length === 0 && <p className="text-muted">{f.noOtherMessages}</p>}
              {detail?.thread.map((m) => (
                <div key={m.id} className="grid cursor-pointer grid-cols-[72px_1fr] gap-x-4 rounded-xl p-[12px_10px] text-[13.5px] hover:bg-[rgba(0,0,0,.03)]" onClick={() => setOpenMsg(openMsg === m.id ? null : m.id)}>
                  <time className="pt-[1px] text-faint tabular-nums">{new Date(m.receivedAt).toLocaleDateString(language === "en" ? "en-GB" : fmt, { day: "numeric", month: "short" })}</time>
                  <div>
                    <b className="mr-2 font-[600] text-ink">{m.from}</b>
                    {m.tag && <span className={`inline-block rounded-lg px-[7px] text-[11px] ${m.tag === "Earlier reminder" ? "bg-[#FBEFE9] text-[#B4552F]" : "bg-[#EEEDFB] text-[#4F47D6]"}`}>{t.today.threadTag(m.tag)}</span>}
                    <div className="mt-[2px] text-ink-2">{m.subject}</div>
                    {openMsg === m.id && m.id === d.sourceRef.providerMessageId && detail.original.body && <div className="mt-2 whitespace-pre-wrap border-t border-dashed border-line pt-2 text-ink">{detail.original.body.slice(0, 2000)}</div>}
                    {openMsg === m.id && m.id !== d.sourceRef.providerMessageId && <div className="mt-2 border-t border-dashed border-line pt-2 text-[12.5px] text-muted">{f.earlierInGmail}<a className="text-blue" href={gmail} target="_blank" rel="noreferrer">{f.openThread}</a></div>}
                  </div>
                </div>
              ))}
            </div>
          )}
          {mode === "draft" && draftable && <DraftPanel decisionId={d.decisionId} threadId={d.sourceRef.providerConversationId} anchorMessageId={d.sourceRef.providerMessageId} initial={detail?.draftState} explicitOnly={dispo === "uncertain"} why={d.replyDisposition?.why} />}
          {mode === "original" && (
            <div>
              {!detail && !error && <p className="text-muted">{f.fetchingOriginal}</p>}
              {error && <p className="text-red">{error}</p>}
              {detail && (
                <>
                  <small className="mb-[14px] grid grid-cols-[auto_1fr] gap-x-[14px] gap-y-[3px] border-b border-line pb-3 text-[12.5px] text-muted">
                    <span>{f.from}</span><b className="font-[500] text-ink">{detail.original.from}</b>
                    <span>{f.to}</span><b className="font-[500] text-ink">{detail.original.to}</b>
                    <span>{f.when}</span><b className="font-[500] text-ink">{when(detail.original.when)}</b>
                    <span>{f.subject}</span><b className="font-[500] text-ink">{detail.original.subject}</b>
                    <span>{f.attached}</span><span className="text-ink">{detail.original.attachmentsKnown ? (detail.original.attachments.length ? detail.original.attachments.join(", ") : f.none) : f.notFetched}</span>
                  </small>
                  <pre className="m-0 whitespace-pre-wrap font-[inherit] text-ink">{detail.original.body}</pre>
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-[10px] px-[26px] pb-[22px] pt-[14px]">
          {(mode === "brief" || mode === "original") && (
            <>
              <button type="button" onClick={() => onAct("primary")} className="h-10 rounded-xl bg-ink px-[18px] text-[14px] font-[500] text-white">{d.primary?.label ?? d.recommendedAction.buttonLabel}</button>
              {mode === "brief" && <button type="button" onClick={() => onAct("secondary")} className="h-10 rounded-xl bg-[rgba(0,0,0,.05)] px-[18px] text-[14px] font-[500]">{d.secondary?.label ?? t.common.actions.later}</button>}
            </>
          )}
          {mode === "draft" && (
            <span className="text-[12.5px] text-muted">{f.sendConfirmHint}</span>
          )}
          {mode === "thread" && <span className="text-[12.5px] text-muted">{f.threadHint}</span>}
          <a href={gmail} target="_blank" rel="noreferrer" className="ml-auto h-10 px-[6px] text-[13px] leading-10 text-muted no-underline hover:text-ink">{f.openInGmail}</a>
        </div>
      </div>
    </div>
  );
}
