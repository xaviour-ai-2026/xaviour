"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Decision } from "@xaviour/core/schemas";
import { HeroLine } from "@/components/ui/HeroLine";
import { useEntrance } from "@/components/ui/SpaceEntrance";
import { toast } from "@/components/ui/Toast";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useLoadStatus, useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";
import type { Dict } from "@/lib/i18n";
import { CompletionCard } from "./CompletionCard";
import { FocusView, type FocusMode } from "./FocusView";
import { TodayDeck } from "./TodayDeck";

/** Completion transition length: the card "exhales" for this long, then leaves the deck. */
const LEAVE_MS = 700;
/** Undo toast lifetime (the reversible interval). */
const UNDO_MS = 5000;

/**
 * Today (v7, locked 2026-08-17): brief → one-decision deck → Focus.
 *
 * Act flow (2026-08-18 polish): the lifecycle mutation runs FIRST; only after
 * the server confirms does the card show a brief completion transition, then it
 * LEAVES the active deck (no resolved shell stays in the carousel), the count
 * drops, the next unresolved decision springs into focus, and the reversible
 * Undo toast appears. A failed mutation leaves the card exactly where it was
 * and surfaces the failure. Deferred cards move to the back of the queue after
 * the same transition. Cards come back only through Undo, or when a genuinely
 * newer notice reopens the actionable server-side.
 */
export function TodaySpace({ isActive }: { isActive: boolean }) {
  const data = useData();
  const { t } = useT();
  const tt = t.today;
  const summary = useProviderQuery(useCallback((d: DataProvider) => d.getTodaySummary(), []));
  const decisions = useProviderQuery(useCallback((d: DataProvider) => d.getDecisions(), []));

  const [index, setIndex] = useState(0);
  /** decisionId → outcome line, ONLY while the completion transition plays. */
  const [leaving, setLeaving] = useState<Map<string, string>>(new Map());
  /** Cards whose mutation is in flight (buttons disabled, no double-submit). */
  const [busy, setBusy] = useState<Set<string>>(new Set());
  /** Decisions cleared in this session — drives the completed state and its count. */
  const [cleared, setCleared] = useState(0);
  const [focus, setFocus] = useState<{ d: Decision; mode: FocusMode } | null>(null);
  const [undo, setUndo] = useState<{ id: string; label: string; cleared: boolean } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const startAtRef = useRef<number | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);
  /** Visual order is frozen while a transition plays, so a deferred card doesn't jump before it "exhales". */
  const frozenOrder = useRef<string[]>([]);
  /** After Undo, focus the restored card once it is back in the deck. */
  const pendingFocus = useRef<string | null>(null);

  // Active deck = undecided decisions (+ any card still playing its exit).
  const cards = useMemo(() => {
    const live = (decisions ?? []).filter((d) => d.state !== "decided" || leaving.has(d.decisionId));
    if (leaving.size === 0) { frozenOrder.current = live.map((d) => d.decisionId); return live; }
    const rank = new Map(frozenOrder.current.map((id, i) => [id, i]));
    return [...live].sort((a, b) => (rank.get(a.decisionId) ?? 1e9) - (rank.get(b.decisionId) ?? 1e9));
  }, [decisions, leaving]);
  const openLeft = cards.filter((c) => c.state !== "decided").length;
  const complete = decisions !== undefined && cards.length === 0 && cleared > 0;
  const empty = decisions !== undefined && cards.length === 0 && cleared === 0;
  // The hero leads the deck: once the last open card is decided it reads as done while the exit plays underneath.
  const heroDone = complete || (decisions !== undefined && openLeft === 0 && cleared > 0);

  useEffect(() => { if (isActive && startAtRef.current === null) startAtRef.current = Date.now(); }, [isActive]);
  useEffect(() => { if (complete && elapsed === null) setElapsed(Math.max(1, Math.round((Date.now() - (startAtRef.current ?? Date.now())) / 1000))); }, [complete, elapsed]);
  // When a card leaves, the next one is already at this index; only clamp at the end of the deck.
  useEffect(() => { if (index > Math.max(0, cards.length - 1)) setIndex(Math.max(0, cards.length - 1)); }, [cards.length, index]);
  useEffect(() => () => { leaveTimers.current.forEach(clearTimeout); if (undoTimer.current) clearTimeout(undoTimer.current); }, []);
  useEffect(() => {
    if (!pendingFocus.current) return;
    const i = cards.findIndex((c) => c.decisionId === pendingFocus.current);
    if (i >= 0) { setIndex(i); pendingFocus.current = null; }
  }, [cards]);

  const startLeave = useCallback((id: string, outcome: string, wrapToStart = false) => {
    setLeaving((m) => new Map(m).set(id, outcome));
    const t = setTimeout(() => {
      leaveTimers.current.delete(id);
      setLeaving((m) => { const n = new Map(m); n.delete(id); return n; });
      if (wrapToStart) setIndex(0); // deferred the last card: "next" is the front of the queue
    }, LEAVE_MS);
    leaveTimers.current.set(id, t);
  }, []);

  // `which` is primary/secondary, or an explicit "More" option (an existing lifecycle key from d.alternatives).
  const act = useCallback(async (d: Decision, which: "primary" | "secondary" | { key: string; label: string }) => {
    if (busy.has(d.decisionId) || leaving.has(d.decisionId)) return;
    const a = typeof which === "string" ? (which === "primary" ? d.primary : d.secondary) : { key: which.key, label: which.label, outcome: d.alternatives.find((x) => x.key === which.key)?.detail ?? which.label, opensOriginal: false };
    const key = a?.key ?? (which === "primary" ? "recommended" : d.alternatives[0]?.key ?? "later");
    const label = a?.label ?? (which === "primary" ? d.recommendedAction.buttonLabel : d.alternatives[0]?.title ?? t.common.actions.later);
    const outcome = a?.outcome ?? (which === "secondary" ? d.alternatives[0]?.detail ?? label : d.recommendedAction.outcome);
    if (a?.opensOriginal) window.open(`https://mail.google.com/mail/u/0/#all/${d.sourceRef.providerConversationId}`, "_blank", "noreferrer");
    setFocus(null);
    setBusy((s) => new Set(s).add(d.decisionId));
    try {
      // 1–2) the EXISTING lifecycle mutation, awaited: "later"/"delegate" defer; everything else decides.
      if (key === "later" || key === "delegate") await data.deferDecision(d.decisionId); else await data.decideDecision(d.decisionId, key);
    } catch (e) {
      // Failure: the card stays exactly where it is; say so.
      toast(tt.act.saveFailed(e instanceof Error ? e.message : "").trim());
      setBusy((s) => { const n = new Set(s); n.delete(d.decisionId); return n; });
      return;
    }
    setBusy((s) => { const n = new Set(s); n.delete(d.decisionId); return n; });
    // 3–6) brief completion transition, then the card leaves; the next card is already in place.
    const clearedIt = !(key === "later" || key === "delegate");
    startLeave(d.decisionId, outcome, !clearedIt && cards.findIndex((c) => c.decisionId === d.decisionId) === cards.length - 1);
    if (clearedIt) setCleared((n) => n + 1);
    // 7) reversible Undo for the normal interval.
    setUndo({ id: d.decisionId, label: `${d.person.name}: ${label}`, cleared: clearedIt });
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
  }, [busy, leaving, data, startLeave, cards, t, tt]);

  const doUndo = useCallback(async () => {
    if (!undo) return;
    const { id, cleared: wasCleared } = undo;
    setUndo(null);
    const t = leaveTimers.current.get(id);
    if (t) { clearTimeout(t); leaveTimers.current.delete(id); }
    try {
      await data.undoDecision(id);
      setLeaving((m) => { const n = new Map(m); n.delete(id); return n; });
      if (wasCleared) setCleared((n) => Math.max(0, n - 1));
      toast(tt.act.undone);
      pendingFocus.current = id; // decided cards return in place; a deferred one stays at the back — focus it wherever it now sits
    } catch (e) {
      // The decision stayed decided server-side: let the card finish leaving rather than freeze as a shell, and offer Undo again.
      setLeaving((m) => { const n = new Map(m); n.delete(id); return n; });
      setUndo(undo);
      if (undoTimer.current) clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
      toast(tt.act.undoFailed(e instanceof Error ? e.message : tt.act.tryAgain));
    }
  }, [undo, data, tt]);

  const load = useLoadStatus();
  // "Loading" covers both "nothing fetched yet" and the server's cold phase: the first sync is still
  // running and every list is empty because nothing has been read, not because the day is clear.
  const loading = decisions === undefined || summary === undefined || load.phase === "cold" || (load.phase === "failed" && summary?.messagesUnderstood === 0 && decisions?.length === 0);
  const waitCopy = load.phase === "reconnect"
    ? tt.wait.reconnect
    : load.phase === "error"
      ? tt.wait.error(load.reason ?? tt.wait.requestFailed, load.retryInMs ? Math.ceil(load.retryInMs / 1000) : null)
      : load.phase === "failed"
        ? tt.wait.failed(load.reason ?? tt.wait.lastReadFailed)
        : load.phase === "cold"
          ? tt.wait.cold
          : tt.wait.oneMoment;
  // Time-to-clear derives from what is actually left, never hardcoded.
  const minsToClear = Math.max(1, Math.round(openLeft * 0.5));
  const heroLead = loading ? tt.hero.reading : heroDone ? tt.hero.clear : empty ? tt.hero.nothingNeedsYou : tt.hero.decisionsLeft(openLeft);
  const heroSub = loading ? waitCopy : heroDone ? tt.hero.watchingRest : empty
    ? tt.hero.handledQuietly(summary?.handledQuietly ?? 0)
    : tt.hero.readWhileAway(summary?.messagesUnderstood ?? "—");

  return (
    <div className="flex flex-col items-center gap-[18px]">
      {/* The briefing header: date context → headline → briefing sentence → quiet time-to-clear. */}
      <section className="max-w-[620px] text-center">
        <div data-se="eyebrow" className="mb-[6px] text-[12px] font-[660] tracking-[.02em] text-muted">{summary?.dayLabel ? (/brief/i.test(summary.dayLabel) ? summary.dayLabel : `${summary.dayLabel} · ${daypartLabel(t)}`) : ""}</div>
        <h1 data-se="hero" className={`m-0 font-[620] leading-[1.08] tracking-[-.028em] ${heroDone || empty ? "text-[24px]" : "text-[33px]"}`}>
          {loading ? heroLead : <TypedHero lead={heroLead} />}
        </h1>
        <p data-se="copy" className="mb-0 mt-[8px] text-[15px] leading-[1.5] text-ink-2">{heroSub}</p>
        {loading && (load.phase === "error" || load.phase === "failed") && (
          <button type="button" onClick={() => void data.refresh()} className="mt-[10px] inline-flex h-8 items-center rounded-[10px] border border-line bg-white px-[14px] text-[12.5px] font-[600] text-ink transition-opacity hover:opacity-80">
            {tt.hero.tryAgainNow}
          </button>
        )}
        {!loading && !heroDone && !empty && (
          <div data-se="chip" className="mt-[12px] inline-flex h-[30px] items-center gap-[8px] rounded-full border border-line bg-white/70 px-[13px] shadow-[0_1px_2px_rgba(22,24,29,.03)]">
            <b className="text-[13px] font-[700] tabular-nums tracking-[-.01em]">{tt.hero.minutes(minsToClear)}</b>
            <span className="text-[9px] font-[760] uppercase tracking-[.11em] text-faint">{tt.hero.toClear}</span>
          </div>
        )}
      </section>

      {!loading && !complete && !empty && (
        <div data-se="c1" className="w-full">
          <TodayDeck cards={cards} done={leaving} busy={busy} isActive={isActive} index={index} onIndex={setIndex} onOpen={(d, mode) => setFocus({ d, mode: d.hasDraft || mode !== "draft" ? mode : "brief" })} onAct={(d, w) => void act(d, w)} />
        </div>
      )}
      {/* Never while loading: an empty cold placeholder must not read as "you're clear". */}
      {!loading && (complete || empty) && summary && (
        <div data-se="c1" className="w-full max-w-[720px]">
          <CompletionCard summary={summary} decisionsCompleted={cleared} elapsedSeconds={elapsed ?? 0} />
        </div>
      )}

      {focus && (
        <FocusView decision={focus.d} mode={focus.mode} onMode={(mode) => setFocus({ d: focus.d, mode })} onClose={() => setFocus(null)} onAct={(w) => void act(focus.d, w)} onAlt={(key, label) => void act(focus.d, { key, label })} />
      )}

      {undo && (
        <div role="status" className="fixed bottom-[26px] left-1/2 z-[80] flex -translate-x-1/2 items-center gap-[14px] rounded-[14px] bg-[rgba(22,23,27,.92)] py-[10px] pl-4 pr-3 text-[13.5px] text-white shadow-[0_10px_30px_rgba(0,0,0,.2)] backdrop-blur-[12px]">
          <span>{undo.label}</span>
          <button type="button" onClick={() => void doUndo()} className="rounded-lg bg-white/[.12] px-[10px] py-[5px] font-[600]">{t.common.actions.undo}</button>
        </div>
      )}
    </div>
  );
}

/** "Morning / Afternoon / Evening briefing" — light time context, skipped when the label already carries one (mock seed). */
function daypartLabel(t: Dict): string {
  const h = new Date().getHours();
  const p = t.today.hero.daypart;
  return h < 12 ? p.morning : h < 18 ? p.afternoon : p.evening;
}

/**
 * Types the headline ONCE per full entrance (SpaceEntrance decides when a full
 * entrance happens: first visit this session, or returning after ≥30s). When
 * the line later changes within the same visit — a decision cleared, count
 * dropped — it swaps instantly instead of retyping. Quick/none entrances and
 * reduced motion render plain text.
 */
function TypedHero({ lead }: { lead: string }) {
  const { mode, runId } = useEntrance();
  const first = useRef<{ runId: number; lead: string } | null>(null);
  if (first.current?.runId !== runId) first.current = { runId, lead };
  if (mode === "full" && first.current.lead === lead) return <HeroLine lead={lead} />;
  return <span>{lead}</span>;
}
