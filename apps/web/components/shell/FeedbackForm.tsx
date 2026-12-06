"use client";
/**
 * Send feedback — the in-app form early-access testers use for bugs, ideas and
 * confusing moments. Rendered inside the shared side sheet (components/ui/Sheet).
 *
 * What leaves the browser is built by lib/feedback/payload.ts: type + message,
 * plus (only when "Include current screen context" is on) the Xaviour section,
 * the path and desktop/mobile. Identity, locale, build and browser family are
 * derived on the server. The response never echoes the message back.
 */
import { useState } from "react";
import { useT } from "@/lib/i18n/client";
import { closeSheet } from "@/components/ui/Sheet";
import { buildFeedbackPayload, FEEDBACK_TYPES, MAX_FEEDBACK_CHARS, messageProblem, type FeedbackSection, type FeedbackType } from "@/lib/feedback/payload";

type Phase = "editing" | "sending" | "sent";

export function FeedbackForm({ section }: { section: FeedbackSection }) {
  const { t } = useT();
  const f = t.feedback;
  const [type, setType] = useState<FeedbackType>("bug");
  const [message, setMessage] = useState("");
  const [includeContext, setIncludeContext] = useState(true);
  const [phase, setPhase] = useState<Phase>("editing");
  const [error, setError] = useState<string | null>(null);

  async function send() {
    const problem = messageProblem(message);
    if (problem) { setError(problem === "required" ? f.errors.required : f.errors.tooLong(MAX_FEEDBACK_CHARS)); return; }
    setPhase("sending");
    setError(null);
    const body = buildFeedbackPayload({ type, message, includeContext }, { section, pathname: window.location.pathname, isMobile: window.matchMedia("(max-width: 767px), (pointer: coarse)").matches });
    try {
      const res = await fetch("/api/feedback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (res.ok) { setPhase("sent"); return; }
      setError(res.status === 429 ? f.errors.rateLimited : f.errors.failed);
    } catch {
      setError(f.errors.failed);
    }
    setPhase("editing");
  }

  if (phase === "sent") {
    return (
      <div role="status" className="flex flex-col items-start gap-4 py-2">
        <p className="m-0 text-[15px] font-[600] text-ink">{f.sent}</p>
        <button type="button" onClick={closeSheet} className="h-9 rounded-[11px] bg-ink px-4 text-[13px] font-[600] text-white">{f.close}</button>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="flex flex-col gap-4">
      <div>
        <div className="mb-2 text-[12px] font-[600] text-ink-2">{f.typeLabel}</div>
        <div role="radiogroup" aria-label={f.typeLabel} className="flex flex-wrap gap-1.5">
          {FEEDBACK_TYPES.map((k) => (
            <button key={k} type="button" role="radio" aria-checked={type === k} onClick={() => setType(k)}
              className={`h-8 rounded-[10px] border px-3 text-[12.5px] font-[600] ${type === k ? "border-ink bg-ink text-white" : "border-line bg-white text-ink-2 hover:text-ink"}`}>
              {f.types[k]}
            </button>
          ))}
        </div>
      </div>
      <label className="flex flex-col gap-2">
        <span className="text-[12px] font-[600] text-ink-2">{f.messageLabel}</span>
        <textarea value={message} onChange={(e) => setMessage(e.target.value)} maxLength={MAX_FEEDBACK_CHARS} rows={6} required
          placeholder={f.placeholder}
          className="w-full resize-y rounded-[12px] border border-line bg-white p-3 text-[14px] leading-[1.5] text-ink outline-none focus:border-ink" />
        <span className="self-end text-[11px] text-faint">{f.counter(message.length, MAX_FEEDBACK_CHARS)}</span>
      </label>
      <label className="flex items-start gap-2.5">
        <input type="checkbox" checked={includeContext} onChange={(e) => setIncludeContext(e.target.checked)} className="mt-[3px]" />
        <span className="flex flex-col">
          <span className="text-[13px] font-[600] text-ink">{f.includeContext}</span>
          <span className="text-[11.5px] text-muted">{f.contextHint}</span>
        </span>
      </label>
      {error && <p role="alert" className="m-0 text-[12.5px] text-red">{error}</p>}
      <div className="flex items-center gap-2">
        <button type="submit" disabled={phase === "sending"} className="h-9 rounded-[11px] bg-ink px-4 text-[13px] font-[600] text-white disabled:opacity-60">
          {phase === "sending" ? f.sending : f.send}
        </button>
        <button type="button" onClick={closeSheet} className="h-9 rounded-[11px] border border-line bg-white px-4 text-[13px] font-[600] text-ink-2">{f.cancel}</button>
      </div>
    </form>
  );
}
