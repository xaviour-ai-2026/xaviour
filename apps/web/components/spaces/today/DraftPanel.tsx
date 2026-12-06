"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DraftState } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { useData } from "@/lib/data/useData";
import { openSendConfirm } from "@/components/compose/ComposeHost";
import { saveReplyDraft, type SendOutcome } from "@/lib/actions/client";
import { useT } from "@/lib/i18n/client";

/**
 * Focus → Draft. "Here's the reply I prepared —", then the draft. Two ways to
 * change it: Edit (saved verbatim, no model call) and "Ask Xaviour to change
 * it" (one bounded revision). Save to Gmail creates a REAL draft through the
 * typed CREATE_DRAFT action (recipients derived server-side from the thread —
 * Phase 3 binding unchanged); Send goes through the explicit SEND_EMAIL
 * confirmation and never reports Sent on an unknown outcome.
 */
export function DraftPanel({ decisionId, threadId, anchorMessageId, initial, explicitOnly = false, why = [] }: { decisionId: string; threadId: string; anchorMessageId: string; initial?: DraftState; explicitOnly?: boolean; why?: string[] }) {
  const data = useData();
  const { t } = useT();
  const tx = t.today.draft;
  // Fixed copy for every path this panel can't vouch for — a server error or a caught exception is never shown to the user.
  const DRAFT_FALLBACK_NOTE = tx.fallbackNote;
  const [state, setState] = useState<DraftState | undefined>(initial);
  // uncertain disposition: nothing proactive — wait for an explicit "Write a reply".
  const [wanted, setWanted] = useState(!explicitOnly || initial?.status === "ready");
  const [busy, setBusy] = useState<"preparing" | "revising" | null>(initial?.status === "ready" || !wanted ? null : "preparing");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(initial?.body ?? "");
  const [ask, setAsk] = useState("");
  const askRef = useRef<HTMLInputElement>(null);
  // Real-Gmail-draft lifecycle: saved ids + a dirty marker so Send always
  // sends what is on screen (re-saving first when the text changed).
  const [savedDraft, setSavedDraft] = useState<{ draftId: string; threadId: string } | null>(null);
  const [savedBody, setSavedBody] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [sendNote, setSendNote] = useState<string | null>(null);
  // A reply leaves the mailbox once. Recording that here is what stops a
  // second click re-saving the same text and sending a duplicate.
  const [sent, setSent] = useState(false);

  const saveToGmail = useCallback(async (): Promise<{ draftId: string; threadId: string } | null> => {
    const bodyText = state?.body ?? "";
    if (!bodyText.trim()) return null;
    if (savedDraft && savedBody === bodyText) return savedDraft; // unchanged — reuse
    setSaving(true);
    setSendNote(null);
    const result = await saveReplyDraft({ threadId, inReplyToMessageId: anchorMessageId, subject: state?.subject ?? "", body: bodyText });
    setSaving(false);
    if ("error" in result) { setSendNote(result.error); return null; }
    setSavedDraft(result); setSavedBody(bodyText);
    return result;
  }, [anchorMessageId, savedBody, savedDraft, state?.body, state?.subject, threadId]);

  const onSaveClick = useCallback(async () => {
    if (await saveToGmail()) toast(tx.savedToGmail);
  }, [saveToGmail, tx]);

  const onSendDone = useCallback((outcome: SendOutcome) => {
    if (outcome.status === "sent") {
      toast(tx.sent);
      setSendNote(tx.sentNote);
      // The Gmail draft was consumed by the send — never reuse its id.
      setSavedDraft(null); setSavedBody(null); setSent(true);
      return;
    }
    setSendNote(outcome.reason); // failed/uncertain: honest status, never "Sent"
  }, [tx]);

  const onSendClick = useCallback(async () => {
    const target = await saveToGmail();
    // The confirmation renders from the app root: FocusView sits inside the
    // transformed space track, which would otherwise trap a fixed dialog.
    if (target) openSendConfirm({ ...target, onDone: onSendDone });
  }, [saveToGmail, onSendDone]);

  // On demand: prepare the first time this card's Draft tab opens (cached server-side afterwards).
  useEffect(() => {
    let alive = true;
    if (state?.status === "ready" || !wanted) return;
    setBusy("preparing");
    // The failure detail is logged, never put into state — the panel renders its own fixed line.
    data.prepareDraft(decisionId).then((s) => { if (!alive) return; setState(s); setText(s.body ?? ""); setBusy(null); }).catch((e: unknown) => { if (!alive) return; console.error("prepareDraft failed:", e); setState({ decisionId, status: "failed", revisions: 0, canSend: false }); setBusy(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decisionId, wanted]);

  const revise = useCallback(async (instruction: string) => {
    if (!instruction.trim() || busy) return;
    setBusy("revising");
    try { const s = await data.reviseDraft(decisionId, instruction); setState(s); setText(s.body ?? ""); setAsk(""); if (s.status !== "ready") toast(s.status === "unavailable" ? s.note ?? DRAFT_FALLBACK_NOTE : DRAFT_FALLBACK_NOTE); }
    catch (e) { console.error("reviseDraft failed:", e); toast(tx.reviseFailed); }
    finally { setBusy(null); }
  }, [busy, data, decisionId, DRAFT_FALLBACK_NOTE, tx]);

  const saveEdit = useCallback(async () => {
    const s = await data.editDraft(decisionId, text);
    setState(s); setEditing(false); toast(tx.updated);
  }, [data, decisionId, text, tx]);

  if (!wanted) {
    return (
      <div className="flex flex-col gap-3">
        <p className="mb-0 text-[15px] text-ink">{tx.notSure}</p>
        {why.length > 0 && <p className="mb-0 text-[13px] text-muted">{why.join(" ")}</p>}
        <div><button type="button" onClick={() => { setWanted(true); setBusy("preparing"); }} className="h-10 rounded-xl bg-ink px-[16px] text-[14px] font-[500] text-white">{tx.writeReply}</button></div>
      </div>
    );
  }
  if (busy === "preparing" || !state) {
    return <p className="mb-0 text-[15px] text-muted">{tx.preparing}</p>;
  }
  if (state.status === "unavailable" || (state.status === "failed" && !state.body)) {
    // "unavailable" is a deliberate outcome whose note the server authored as product copy; a
    // failure is an error path, so its note is discarded in favour of the fixed line.
    const note = (state.status === "unavailable" ? state.note : undefined) ?? DRAFT_FALLBACK_NOTE;
    return <p className="mb-0 rounded-[14px] border border-line bg-paper-2 p-4 text-[13.5px] text-muted">{note}</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="mb-0 text-[16px] text-ink">{tx.intro}</p>
      {state.subject && <p className="mb-0 text-[13px] text-muted">{tx.subject}<b className="font-[600] text-ink">{state.subject}</b></p>}
      {editing ? (
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(18, Math.max(6, text.split("\n").length + 2))} className="w-full resize-y rounded-[14px] border border-[rgba(18,101,242,.35)] bg-white p-[16px_18px] text-[14.5px] leading-[1.6] text-ink outline-none" />
      ) : (
        <div className={`whitespace-pre-wrap rounded-[14px] border border-line bg-[#FAFAF8] p-[18px_20px] text-[14.5px] leading-[1.6] text-ink ${busy === "revising" ? "opacity-50" : ""}`}>{state.body}</div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
        {state.intent && <span>{state.intent}</span>}
        <span className="text-faint">· {state.origin === "edited" ? tx.editedByYou : state.origin === "revised" ? tx.revised(state.revisions) : tx.preparedByXaviour}{state.usage && state.usage.costUsd > 0 ? ` · ${Math.round(state.usage.latencyMs / 100) / 10}s` : ""}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {editing ? (
          <>
            <button type="button" onClick={() => void saveEdit()} className="h-9 rounded-xl bg-ink px-[14px] text-[13px] font-[500] text-white">{tx.saveEdit}</button>
            <button type="button" onClick={() => { setEditing(false); setText(state.body ?? ""); }} className="h-9 rounded-xl bg-[rgba(0,0,0,.05)] px-[14px] text-[13px] font-[500]">{t.common.actions.cancel}</button>
          </>
        ) : (
          <button type="button" disabled={!!busy} onClick={() => setEditing(true)} className="h-9 rounded-xl bg-[rgba(0,0,0,.05)] px-[14px] text-[13px] font-[500] hover:bg-[rgba(0,0,0,.08)] disabled:opacity-60">{tx.edit}</button>
        )}
        {tx.quick.map((q) => (
          <button key={q} type="button" disabled={!!busy || editing} onClick={() => void revise(q)} className="h-9 rounded-full border border-line bg-white px-3 text-[12.5px] text-ink-2 hover:bg-[rgba(0,0,0,.03)] disabled:opacity-50">{q}</button>
        ))}
      </div>
      <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); void revise(ask); }}>
        <input ref={askRef} value={ask} onChange={(e) => setAsk(e.target.value)} disabled={!!busy || editing} placeholder={tx.askPlaceholder} className="h-10 flex-1 rounded-xl border border-line bg-white px-[14px] text-[13.5px] outline-none placeholder:text-faint focus:border-[rgba(18,101,242,.35)] disabled:opacity-60" />
        <button type="submit" disabled={!!busy || editing || !ask.trim()} className="h-10 rounded-xl bg-ink px-[14px] text-[13px] font-[500] text-white disabled:opacity-50">{busy === "revising" ? tx.revising : tx.changeIt}</button>
      </form>

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <button type="button" disabled={sent || !!busy || editing || saving || !state.body?.trim()} onClick={() => void onSendClick()} className="h-10 rounded-xl bg-ink px-[18px] text-[14px] font-[500] text-white disabled:opacity-50">
          {sent ? tx.sent : saving ? tx.preparingSend : tx.sendReply}
        </button>
        <button type="button" disabled={sent || !!busy || editing || saving || !state.body?.trim()} onClick={() => void onSaveClick()} className="h-10 rounded-xl bg-[rgba(0,0,0,.05)] px-[16px] text-[14px] font-[500] disabled:opacity-60">
          {tx.saveToGmail}
        </button>
        {savedDraft && savedBody === state.body && !sendNote && (
          <a href="https://mail.google.com/mail/u/0/#drafts" target="_blank" rel="noreferrer" className="text-[12.5px] text-blue no-underline hover:underline">{tx.openInGmail}</a>
        )}
      </div>
      {sendNote && <p className="mb-0 rounded-[12px] border border-line bg-paper-2 px-3 py-2 text-[12.5px] text-muted">{sendNote}</p>}

    </div>
  );
}
