"use client";

import { useEffect, useState } from "react";
import { fetchDraftPreview, sendDraft, type DraftPreview, type SendOutcome } from "@/lib/actions/client";
import { useT } from "@/lib/i18n/client";

/**
 * The final send confirmation — shared by the composer and the reply flow.
 * What it shows is the SERVER's view of the draft (recipients, subject,
 * snippet fetched from Gmail), never a client-rendered copy, so the user
 * confirms exactly what will leave the mailbox. The send itself runs
 * propose → confirm → execute; an unknown outcome is surfaced as uncertain,
 * never as "Sent".
 */
export function SendConfirm({
  draftId,
  threadId,
  onDone,
  onCancel,
}: {
  draftId: string;
  threadId: string;
  onDone: (outcome: SendOutcome) => void;
  onCancel: () => void;
}) {
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const { t } = useT();
  const tx = t.compose.confirm;

  useEffect(() => {
    let alive = true;
    fetchDraftPreview(draftId).then((p) => {
      if (!alive) return;
      if (p) setPreview(p);
      else setError(tx.notFound);
    });
    return () => {
      alive = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- fetch once per draft, as before
  }, [draftId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !sending) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, sending]);

  const doSend = async () => {
    if (!preview || sending) return;
    setSending(true);
    // Pass the previewed revision's messageId — the server refuses the send
    // if the draft was edited after this dialog rendered.
    const outcome = await sendDraft(draftId, threadId || preview.threadId, preview.messageId);
    setSending(false);
    onDone(outcome);
  };

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center p-6" role="dialog" aria-modal="true" aria-label={tx.title} data-send-confirm>
      <div className="absolute inset-0 bg-[rgba(28,31,37,.28)] backdrop-blur-[8px]" onClick={() => !sending && onCancel()} />
      <div className="relative w-full max-w-[440px] rounded-[22px] border border-[rgba(0,0,0,.05)] bg-white p-6 shadow-[0_2px_8px_rgba(20,20,30,.08),0_40px_100px_rgba(20,20,30,.25)]">
        <p className="mb-4 text-[17px] font-[650] tracking-[-.02em] text-ink">{tx.title}</p>
        {error && <p className="mb-4 text-[13.5px] text-red">{error}</p>}
        {!preview && !error && <p className="mb-4 text-[13.5px] text-muted">{tx.checking}</p>}
        {preview && (
          <dl className="m-0 mb-5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13.5px]">
            <dt className="text-muted">{tx.to}</dt>
            <dd className="m-0 break-words text-ink">{preview.to.join(", ") || "—"}</dd>
            {preview.cc.length > 0 && (
              <>
                <dt className="text-muted">{tx.cc}</dt>
                <dd className="m-0 break-words text-ink">{preview.cc.join(", ")}</dd>
              </>
            )}
            <dt className="text-muted">{tx.subject}</dt>
            <dd className="m-0 text-ink">{preview.subject || tx.noSubject}</dd>
            {preview.snippet && (
              <>
                <dt className="text-muted">{tx.preview}</dt>
                <dd className="m-0 text-ink-2">{preview.snippet}</dd>
              </>
            )}
          </dl>
        )}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={sending}
            onClick={onCancel}
            className="h-10 rounded-xl bg-[rgba(0,0,0,.05)] px-[16px] text-[14px] font-[500] disabled:opacity-50"
          >
            {t.common.actions.cancel}
          </button>
          <button
            type="button"
            disabled={!preview || sending}
            onClick={() => void doSend()}
            className="h-10 rounded-xl bg-ink px-[18px] text-[14px] font-[500] text-white disabled:opacity-50"
          >
            {sending ? tx.sending : tx.send}
          </button>
        </div>
      </div>
    </div>
  );
}
