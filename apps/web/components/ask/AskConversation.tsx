"use client";

import { useEffect, useState } from "react";
import type { AskExchange, AskPeek } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { dict, type Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { orbit } from "@/lib/orbit/useOrbit";

/*
 * Ask Xaviour — the conversational control surface of the Communication OS.
 * V5 presentation pass (prototypes/xaviour-compose-v5.html): NOT a chat log and
 * no longer a left-aligned transcript — a centred reading canvas whose spine is
 * orb → eyebrow → large narrative headline → supporting paragraph → object
 * cards → evidence, with the composer below. The logic is unchanged from the
 * approved build: one evolving answer surface, earlier turns collapsed into a
 * strip, contextual actions that only ever confirm.
 *
 * The Xaviour Orbit carries state, so nothing here spins: the headline reveal
 * pulses the orb per word (`speak`), and the overlay drives every other mood.
 * Model/cost metadata renders only in development.
 */

/** Confirmable actions call back into the overlay; display-only actions (mock) just toast. */
export type OnConfirmAction = (exchangeId: string, actionKey: string, label: string) => void;

const DEV = process.env.NODE_ENV === "development";

/** V5 cadence: one word every 110ms, capped so a long lead never stalls the page. */
const REVEAL_STAGGER_MS = 110;
const REVEAL_CAP_MS = 3000;

/** Shared entrance for everything that follows the headline — one keyframe, staggered by role. */
function arrive(delayMs: number, reduced: boolean, durationMs = 500) {
  return reduced ? undefined : { animation: `turn-arrive ${durationMs}ms var(--spring) ${delayMs}ms both` };
}

/** How long the headline takes to finish revealing — the beat every later element waits for. */
function revealMs(text: string, reduced: boolean) {
  return reduced ? 0 : Math.min(text.trim().split(/\s+/).length * REVEAL_STAGGER_MS, REVEAL_CAP_MS);
}

/**
 * V5 emphasis: the closing clause of the lead carries the blue accent.
 * Purely presentational — the server sends ONE `lead` string, so the split is a
 * deterministic sentence/clause boundary and never invents or reorders words.
 */
function splitAccent(lead: string): { head: string; accent?: string } {
  const s = lead.trim();
  const sentence = /^(.*[.!?])\s+(\S.*)$/.exec(s);
  if (sentence) return { head: sentence[1]!, accent: sentence[2]! };
  const clause = /^(.*?)\s+[—–-]\s+(\S.*)$/.exec(s);
  if (clause) return { head: `${clause[1]!} —`, accent: clause[2]! };
  return { head: s };
}

/** The small uppercase line above every headline (V5 `.ask-k`). */
function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-[14px] max-w-[70ch] text-center text-[11px] font-[700] uppercase leading-[1.5] tracking-[.22em] text-faint">
      {children}
    </div>
  );
}

/** History rail: the last turns (question → lead), newest last. Tap one to re-read it AND restore its context. Nothing is discarded. */
export function HistoryStrip({ exchanges, onPick }: { exchanges: AskExchange[]; onPick: (ex: AskExchange) => void }) {
  const { t } = useT();
  if (exchanges.length === 0) return null;
  const shown = exchanges.slice(-8);
  return (
    <ol className="m-0 mt-12 grid w-full max-w-[620px] list-none gap-[2px] p-0">
      <li className="mb-1 text-center text-[10.5px] font-[800] uppercase tracking-[.2em] text-faint">
        {exchanges.length > shown.length
          ? t.ask.history.earlierMore(exchanges.length - shown.length)
          : t.ask.history.earlier}
      </li>
      {shown.map((ex) => (
        <li key={ex.exchangeId}>
          <button
            type="button"
            onClick={() => onPick(ex)}
            className="grid w-full grid-cols-[minmax(0,1fr)] gap-[2px] rounded-[14px] border-0 bg-transparent px-4 py-[9px] text-left transition-colors duration-150 hover:bg-white/70"
          >
            <span className="truncate text-[12.5px] font-[700] text-faint">{ex.userText}</span>
            <span className="truncate text-[13.5px] font-[560] text-ink-2">{ex.response.lead ?? ex.response.prose}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

/** The current answer, V5 centre column: eyebrow, narrative headline, sub-paragraph, cards, actions, evidence. */
export function AnswerSurface({ exchange, userLabel, reduced, onRefine, onConfirm, onAsk, onOpen }: { exchange: AskExchange; userLabel: string; reduced: boolean; onRefine: () => void; onConfirm?: OnConfirmAction; onAsk?: (text: string) => void; onOpen?: (kind: string, id: string) => void }) {
  const r = exchange.response;
  // A lead is the headline and prose supports it; without a lead the prose IS the answer.
  const headline = r.lead ?? r.prose;
  const sub = r.lead ? r.prose : null;
  const { head, accent } = splitAccent(headline);
  const after = revealMs(headline, reduced);
  return (
    <section aria-live="polite" className="flex w-full flex-col items-center">
      <Eyebrow>
        {userLabel} · {exchange.userText}
      </Eyebrow>
      <h2 className="m-0 max-w-[20ch] text-center text-[clamp(34px,4.6vw,58px)] font-[760] leading-[1.06] tracking-[-.035em] text-ink [text-wrap:balance]">
        <BlurReveal text={head} accent={accent} instant={reduced} stagger={REVEAL_STAGGER_MS} pulse={!reduced} />
      </h2>
      {sub && (
        <p
          className="m-0 mt-[18px] max-w-[62ch] whitespace-pre-line text-center text-[16.5px] font-[500] leading-[1.6] text-muted [text-wrap:balance]"
          style={arrive(after + 120, reduced)}
        >
          {sub}
        </p>
      )}
      {r.objects && r.objects.length > 0 && <ObjectCards objects={r.objects} onAsk={onAsk} onOpen={onOpen} delay={after + 250} reduced={reduced} />}
      {r.draft && <DraftBlock draft={r.draft} delay={after + 320} reduced={reduced} />}
      {r.resultCard && <DecisionBlock card={r.resultCard} exchangeId={exchange.exchangeId} onRefine={onRefine} onConfirm={onConfirm} delay={after + 400} reduced={reduced} />}
      <AnswerFooter response={r} delay={after + 500} reduced={reduced} />
    </section>
  );
}

/**
 * Word-by-word blur-to-focus (V5 `.ask-h .w`): each word rises out of a blur on
 * its own beat, the closing clause in the accent colour. With `pulse` the same
 * cadence kicks the Orbit, so Xaviour visibly speaks the line it is writing.
 */
export function BlurReveal({ text, accent, instant, stagger = 48, pulse = false, accentClassName = "text-blue" }: { text: string; accent?: string; instant: boolean; stagger?: number; pulse?: boolean; accentClassName?: string }) {
  const head = text.trim().split(/\s+/).filter(Boolean);
  const words = accent ? [...head, ...accent.trim().split(/\s+/).filter(Boolean)] : head;
  const headCount = head.length;
  const count = words.length;
  // Per-word orbit kicks are timers, not renders: the reveal is CSS, the presence is canvas.
  useEffect(() => {
    if (instant || !pulse) return;
    const timers = Array.from({ length: count }, (_, i) =>
      setTimeout(() => orbit.hit(0.6), Math.min(i * stagger, REVEAL_CAP_MS)),
    );
    return () => timers.forEach(clearTimeout);
  }, [count, instant, pulse, stagger]);
  if (instant) return <>{accent ? `${text} ${accent}` : text}</>;
  return (
    <>
      {words.map((w, i) => (
        <span key={i} className={i >= headCount ? accentClassName : undefined}>
          <span
            className="inline-block"
            style={{ animation: `word-focus .42s var(--spring) ${Math.min(i * stagger, REVEAL_CAP_MS)}ms both` }}
          >
            {w}
          </span>
          {i < words.length - 1 ? " " : ""}
        </span>
      ))}
    </>
  );
}

/**
 * Legacy thinking indicator. The Ask surface no longer spins — the Orbit's
 * `think` mood IS the state — so this survives only for the Quick Peek fetch
 * and the film capture, where no orb is on screen.
 */
export function ThinkingDots() {
  return (
    <span className="inline-flex h-8 items-center gap-[7px] pt-[7px]">
      {[0, 1, 2].map((i) => (
        <i key={i} className="h-[7px] w-[7px] rounded-full bg-[#aeb5c1]" style={{ animation: `think-pulse 1.15s ease-in-out ${i * 0.14}s infinite` }} />
      ))}
    </span>
  );
}

/** Contextual actions, centred under the answer. Tapping a confirmable action IS the confirmation. */
function DecisionBlock({ card, exchangeId, onRefine, onConfirm, delay, reduced }: { card: NonNullable<AskExchange["response"]["resultCard"]>; exchangeId: string; onRefine: () => void; onConfirm?: OnConfirmAction; delay: number; reduced: boolean }) {
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const tx = useT().t.ask.decision;
  return (
    <div className="mt-[28px] flex w-full max-w-[860px] flex-col items-center gap-[14px]" style={arrive(delay, reduced)}>
      {(card.label || card.detail) && (
        <div className="flex flex-wrap items-center justify-center gap-3 text-[10.5px] font-[800] uppercase tracking-[.14em] text-faint">
          <strong className="text-blue">{card.label}</strong>
          {card.detail && (<><span className="h-1 w-1 rounded-full bg-[#aeb5c0]" /><span className="max-w-[560px] truncate normal-case tracking-normal font-[650] text-ink-2">{card.detail}</span></>)}
          <span className="h-1 w-1 rounded-full bg-[#aeb5c0]" />
          <span>{confirmed ? tx.confirmed : tx.nothingSent}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-center gap-3">
        {card.actions.map((a) => {
          const isConfirmed = confirmed === a.key;
          return (
            <button
              key={`${exchangeId}-${a.key}`}
              type="button"
              title={a.outcome}
              disabled={isConfirmed || (!!confirmed && !!a.confirmable)}
              onClick={() => {
                setConfirmed(a.key);
                if (a.confirmable && onConfirm) onConfirm(exchangeId, a.key, a.label);
                else toast(a.outcome);
              }}
              className="h-[46px] rounded-[15px] border-0 bg-ink px-[20px] text-[14px] font-[740] text-white shadow-[0_10px_25px_rgba(20,24,32,.16)] transition-all duration-[220ms] ease-spring enabled:hover:-translate-y-px disabled:opacity-55"
            >
              {isConfirmed ? tx.confirmedCheck : a.label}
            </button>
          );
        })}
        <button type="button" onClick={onRefine} className="border-0 bg-transparent px-2 py-[10px] text-[14px] font-[700] text-muted hover:text-ink">
          {tx.refine}
        </button>
      </div>
      <span className="text-[12px] font-[600] text-faint">{tx.needsConfirmation}</span>
    </div>
  );
}

/** Communication objects the answer is about — V5 280px cards, allowlisted kinds only. Tapping one with a `prompt` asks it. */
function ObjectCards({ objects, onAsk, onOpen, delay, reduced }: { objects: NonNullable<AskExchange["response"]["objects"]>; onAsk?: (text: string) => void; onOpen?: (kind: string, id: string) => void; delay: number; reduced: boolean }) {
  const kindLabel = useT().t.ask.kind;
  return (
    <ul className="m-0 mt-[26px] flex max-w-[1000px] list-none flex-wrap justify-center gap-[14px] p-0">
      {objects.map((o, i) => {
        // A card with a prompt asks it; any other card opens a bounded quick context for the object.
        const click = o.prompt && onAsk ? () => onAsk(o.prompt!) : onOpen && o.kind !== "draft" ? () => onOpen(o.kind, o.id) : undefined;
        const Tag = click ? "button" : "div";
        return (
          <li key={`${o.kind}-${o.id}`} style={arrive(delay + i * 120, reduced)}>
            <Tag
              {...(Tag === "button" ? { type: "button" as const, onClick: click } : {})}
              className={`grid w-[280px] gap-[3px] rounded-[18px] border border-line bg-white px-[18px] py-4 text-left shadow-[0_2px_8px_rgba(20,20,30,.05),0_22px_50px_-20px_rgba(20,20,30,.12)] transition-transform duration-[220ms] ease-spring ${Tag === "button" ? "cursor-pointer hover:-translate-y-[3px]" : ""}`}
            >
              <span className="flex items-center gap-[7px] text-[10.5px] font-[800] uppercase tracking-[.14em] text-faint">
                <i className="h-2 w-2 rotate-45 rounded-[2px] bg-blue not-italic" />
                {kindLabel[o.kind] ?? o.kind}
              </span>
              <span className="mt-[5px] truncate text-[15px] font-[740] tracking-[-.01em] text-ink">{o.title}</span>
              {o.subtitle && <span className="truncate text-[12.5px] font-[560] text-muted">{o.subtitle}</span>}
              {o.meta && o.meta.length > 0 && (
                <span className="mt-[7px] flex flex-wrap gap-1.5">
                  {o.meta.map((m, k) => <span key={k} className="rounded-[8px] bg-black/5 px-[9px] py-[4px] text-[11.5px] font-[600] text-ink-2">{m}</span>)}
                </span>
              )}
            </Tag>
          </li>
        );
      })}
    </ul>
  );
}

/** A prepared reply (shares the Focus Draft cache) — review copy, never a send button. */
function DraftBlock({ draft, delay, reduced }: { draft: NonNullable<AskExchange["response"]["draft"]>; delay: number; reduced: boolean }) {
  const tx = useT().t.ask.draft;
  return (
    <div className="mt-[26px] w-full max-w-[720px] rounded-[18px] border border-line bg-white p-6 text-left shadow-[0_2px_8px_rgba(20,20,30,.05),0_22px_50px_-20px_rgba(20,20,30,.12)]" style={arrive(delay, reduced)}>
      <div className="mb-3 flex items-center gap-3 text-[10.5px] font-[800] uppercase tracking-[.14em] text-faint">
        <strong className="text-blue">{tx.label}</strong>
        <span className="h-1 w-1 rounded-full bg-[#aeb5c0]" />
        <span>{draft.revisions > 0 ? tx.revision(draft.revisions) : tx.prepared} · {tx.notSent}</span>
      </div>
      {draft.subject && <div className="mb-2 text-[15px] font-[740] text-ink">{draft.subject}</div>}
      <p className="m-0 whitespace-pre-line text-[15.5px] leading-[1.62] text-ink-2">{draft.body}</p>
      <div className="mt-4 text-[12.5px] font-[600] text-faint">{tx.hint}</div>
    </div>
  );
}

/** Grounding label + quiet Evidence ▾ (V5 `.ask-evid`); model/cost line only in development. */
function AnswerFooter({ response, delay, reduced }: { response: AskExchange["response"]; delay: number; reduced: boolean }) {
  const [open, setOpen] = useState(false);
  const tx = useT().t.ask.grounding;
  const g = response.grounding;
  const m = response.meta;
  const ev = response.evidence ?? [];
  if (!g && !m && ev.length === 0) return null;
  const gLabel = g === "known" ? tx.known : g === "inferred" ? tx.inferred : g === "mixed" ? tx.mixed : g === "unknown" ? tx.unknown : null;
  return (
    <div className="mt-4 flex w-full max-w-[860px] flex-col items-center text-[12.5px] font-[600]" style={arrive(delay, reduced, 400)}>
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
        {gLabel && <span className={g === "unknown" ? "text-amber" : g === "known" ? "text-green" : "text-muted"}>● {gLabel}</span>}
        {ev.length > 0 && (
          <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="border-0 bg-transparent p-0 text-[12.5px] font-[600] text-muted underline-offset-2 hover:underline">
            {tx.evidence} {open ? "▴" : "▾"} <span className="text-faint">({ev.length})</span>
          </button>
        )}
      </div>
      {open && (
        <ul className="m-0 mt-3 grid w-full max-w-[620px] list-none gap-2 border-l-2 border-line-2 p-0 pl-4 text-left">
          {ev.map((e, i) => (
            <li key={i} className="text-[13px] font-[500] leading-[1.5]"><span className="font-[750] text-ink-2">{e.label}</span>{e.detail ? <span className="text-muted"> — {e.detail}</span> : null}</li>
          ))}
        </ul>
      )}
      {DEV && m && (
        <div className="mt-2 text-[11.5px] font-[500] text-faint">
          {m.bedrock ? `Sonnet · ${m.inputTokens ?? 0}→${m.outputTokens ?? 0} tok · $${(m.costUsd ?? 0).toFixed(3)}` : "No AI call"} · {m.route} · {m.latencyMs} ms
        </div>
      )}
    </div>
  );
}

/** Contextual suggestions next to the input — follow-ups when a draft/person is in play, openers otherwise. */
export function suggestedPrompts(last: AskExchange | undefined, t: Dict = dict("en")): string[] {
  const p = t.ask.prompts;
  if (!last) return [...p.openers];
  const st = last.response.state;
  if (last.response.draft || st?.draftId) return [...p.draft];
  if (st?.object) return [...p.object];
  if (st?.person) return [...p.person];
  return [...p.openers];
}

/** "Context: Harrowby · 12 Harbour Row · draft" — what follow-ups will operate on. */
export function contextLabel(last: AskExchange | undefined, t: Dict = dict("en")): string | null {
  const st = last?.response.state;
  if (!st) return null;
  const short = (x?: string) => (x && x.length > 42 ? `${x.slice(0, 41).trimEnd()}…` : x);
  const parts = [st.person, short(st.object ?? st.subject), st.draftId ? t.ask.contextDraft : undefined].filter(Boolean) as string[];
  return parts.length ? parts.join(" · ") : null;
}

/**
 * Quick Peek — a compact detail view for a tapped card (no new turn): summary, sender/date,
 * bounded excerpt (codes masked until Reveal), related messages, Open original. "Ask Xaviour
 * about this" is the secondary path that turns it into a turn and makes it the active object.
 */
export function PeekPanel({ peek, loading, onClose, onReveal, onAsk }: { peek: AskPeek | null; loading: boolean; onClose: () => void; onReveal: () => void; onAsk: () => void }) {
  const [copied, setCopied] = useState(false);
  const { t } = useT();
  const tx = t.ask.peek;
  if (!peek && !loading) return null;
  const code = peek?.revealed && peek.hasCode ? peek.excerpt.match(/\b\d{4,8}\b/)?.[0] : undefined;
  return (
    <aside aria-label={tx.title} className="mt-[26px] w-full max-w-[720px] rounded-[18px] border border-line bg-white p-5 text-left shadow-[0_2px_8px_rgba(20,20,30,.05),0_22px_50px_-20px_rgba(20,20,30,.12)]" style={{ animation: "turn-arrive .42s var(--spring) both" }}>
      <div className="mb-2 flex items-center gap-3 text-[10.5px] font-[800] uppercase tracking-[.14em] text-faint">
        <strong className="text-blue">{tx.title}</strong>
        {peek && <><span className="h-1 w-1 rounded-full bg-[#aeb5c0]" /><span>{t.ask.kind[peek.kind] ?? peek.kind}</span></>}
        <button type="button" onClick={onClose} className="ml-auto border-0 bg-transparent text-[12px] font-[700] normal-case tracking-normal text-muted">{t.common.actions.close}</button>
      </div>
      {loading && !peek && <ThinkingDots />}
      {peek && (
        <>
          <div className="text-[17px] font-[760] leading-[1.3] tracking-[-.015em] text-ink">{peek.title}</div>
          {peek.subtitle && <div className="mt-[2px] text-[13px] font-[650] text-muted">{peek.subtitle}</div>}
          {peek.summary && <p className="m-0 mt-3 text-[14.5px] leading-[1.55] text-ink-2">{peek.summary}</p>}
          {peek.excerpt && (
            <blockquote className="m-0 mt-3 border-l-2 border-[rgba(18,101,242,.4)] pl-4 text-[14px] leading-[1.55] text-ink-2">
              {peek.excerpt}
              {peek.hasCode && !peek.revealed && <button type="button" onClick={onReveal} className="ml-2 rounded-[8px] border border-line-2 bg-white px-2 py-[2px] text-[12px] font-[700] text-blue">{tx.revealCode}</button>}
              {code && <button type="button" onClick={() => { void navigator.clipboard?.writeText(code).then(() => setCopied(true)); }} className="ml-2 rounded-[8px] border border-line-2 bg-white px-2 py-[2px] text-[12px] font-[700] text-blue">{copied ? tx.copied : tx.copyCode}</button>}
            </blockquote>
          )}
          {peek.related.length > 0 && (
            <ul className="m-0 mt-3 grid list-none gap-1 p-0">
              {peek.related.map((r) => (
                <li key={r.id} className="text-[13px] text-muted"><span className="font-[700] text-ink-2">{r.from}</span> · {r.at.slice(0, 10)}{r.excerpt ? <span> — {r.excerpt}</span> : null}</li>
              ))}
            </ul>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {peek.openUrl && <a href={peek.openUrl} target="_blank" rel="noreferrer" className="h-[38px] rounded-[13px] bg-ink px-4 text-[13.5px] font-[740] leading-[38px] text-white no-underline">{tx.openOriginal}</a>}
            <button type="button" onClick={onAsk} className="border-0 bg-transparent text-[13.5px] font-[700] text-muted hover:text-ink">{tx.askAbout}</button>
          </div>
        </>
      )}
    </aside>
  );
}
