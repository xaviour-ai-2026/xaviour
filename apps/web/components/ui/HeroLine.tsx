"use client";

import { useEffect, useRef, useState } from "react";
import { motionParam, useEntrance } from "./SpaceEntrance";

const TYPE_START_DELAY_MS = 180; // the eyebrow's beat — also the "stays" settle window
const TARGET_TOTAL_MS = 800; // full line target (700-900ms)
const CARET_LINGER_MS = 350;

type Props = {
  /** Black lead text. "\n" renders as a line break. */
  lead: string;
  /** Blue accent phrase, typed after the lead. */
  accent?: string;
  accentClassName?: string;
};

function withBreaks(text: string) {
  const parts = text.split("\n");
  return parts.map((p, i) => (
    <span key={i}>
      {i > 0 && <br />}
      {p}
    </span>
  ));
}

/**
 * The hero's key line. In a full entrance it visibly types itself —
 * character by character, lead first, then the accent — with a blinking
 * caret that vanishes on completion. A ghost copy reserves the final layout
 * so nothing reflows while typing. Quick/none entrances render instantly.
 * Purely visual: never blocks input.
 */
export function HeroLine({ lead, accent = "", accentClassName = "not-italic text-blue" }: Props) {
  const { mode, runId } = useEntrance();
  const total = lead.length + accent.length;
  const [typed, setTyped] = useState(total);
  const [caret, setCaret] = useState(false);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  useEffect(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (mode !== "full") {
      setTyped(total);
      setCaret(false);
      return;
    }
    setTyped(0);
    setCaret(true);
    const slow = motionParam() === "slow";
    const charMs = Math.min(30, Math.max(14, TARGET_TOTAL_MS / Math.max(1, total))) * (slow ? 3 : 1);
    const start = setTimeout(() => {
      const tick = (n: number) => {
        setTyped(n);
        if (n < total) {
          timers.current.push(setTimeout(() => tick(n + 1), charMs));
        } else {
          timers.current.push(setTimeout(() => setCaret(false), CARET_LINGER_MS));
        }
      };
      tick(1);
    }, TYPE_START_DELAY_MS * (slow ? 2 : 1));
    timers.current.push(start);
    return () => {
      timers.current.forEach(clearTimeout);
      timers.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, runId, lead, accent]);

  const leadShown = lead.slice(0, Math.min(typed, lead.length));
  const accentShown = accent.slice(0, Math.max(0, typed - lead.length));
  const typing = typed < total;
  const full = (
    <>
      {withBreaks(lead)}
      {accent && <em className={accentClassName}>{accent}</em>}
    </>
  );

  if (mode !== "full" || (!typing && !caret)) {
    return <span role="text">{full}</span>;
  }

  return (
    <span role="text" aria-label={`${lead.replace("\n", " ")} ${accent}`.trim()} className="relative block">
      <span aria-hidden className="invisible">
        {full}
      </span>
      <span aria-hidden className="absolute inset-0">
        {withBreaks(leadShown)}
        {accentShown && <em className={accentClassName}>{accentShown}</em>}
        {caret && (
          <i className={`hero-caret ${typed >= lead.length ? "text-blue" : "text-ink"}`} />
        )}
      </span>
    </span>
  );
}
