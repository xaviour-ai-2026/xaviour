"use client";

/**
 * Compose — one writing canvas, not an email form.
 *
 * The user says what they want to convey and @-names who it is for; Xaviour
 * turns that into a finished message they can edit. To/Subject/Body are never
 * asked for up front: they are the OUTPUT, shown as a document once there is
 * enough intent to shape.
 *
 * Everything consequential stays on the server: recipients are validated
 * there, the draft is a real Gmail draft created through COMPOSE_DRAFT, and
 * sending goes through the confirmation-gated SEND_EMAIL action pinned to the
 * exact draft revision the user reviewed. This surface only collects and
 * displays.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "@/components/ui/Toast";
import { saveComposeDraft, type SendOutcome } from "@/lib/actions/client";
import { orbit, Orbit } from "@/lib/orbit/useOrbit";
import { useData, useProviderQuery } from "@/lib/data/useData";
import type { DataProvider } from "@/lib/data/provider";
import { useT } from "@/lib/i18n/client";
import { RecipientMenu, useMentionQuery, type Recipient } from "./RecipientMenu";
import { openSendConfirm } from "./ComposeHost";

/** How a caller pre-fills the canvas. Every field is optional. */
export interface ComposeIntent {
  seed?: string;
  to?: Recipient[];
  /** Reply context: the thread this composition belongs to, if any. */
  replyTo?: { threadId: string; messageId: string; subject?: string };
}

type Tone = "neutral" | "warm" | "formal" | "direct" | "shorter";
type Shaped = { subject: string; body: string; source: "model" | "structured" };

/** Refine menu order; labels come from compose.canvas.refinements (keyed by tone). */
const REFINEMENTS: Tone[] = ["shorter", "warm", "direct", "formal", "neutral"];

/** Enough intent to be worth shaping — below this the canvas stays quiet. */
const MIN_WORDS = 4;

export function ComposeCanvas({
  open,
  intent: seedIntent,
  onClose,
}: {
  open: boolean;
  intent: ComposeIntent;
  onClose: () => void;
}) {
  const data = useData();
  const { t } = useT();
  const tx = t.compose.canvas;
  // The sign-off is the user's own name — without it the letter ends "Best,".
  const me = useProviderQuery(useCallback((d: DataProvider) => d.getUser(), []));
  const [text, setText] = useState(seedIntent.seed ?? "");
  const [recipients, setRecipients] = useState<Recipient[]>(seedIntent.to ?? []);
  const [shaped, setShaped] = useState<Shaped | null>(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [edited, setEdited] = useState({ subject: false, body: false });
  const [shaping, setShaping] = useState(false);
  const [busy, setBusy] = useState<"saving" | "preparing" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refineOpen, setRefineOpen] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [account, setAccount] = useState<{ email: string; state: string } | null>(null);
  // Cache key covers EVERY field the Gmail draft carries: keying on the body
  // alone would silently reuse a draft whose subject or recipients changed.
  const [saved, setSaved] = useState<{ draftId: string; threadId: string; key: string } | null>(null);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const shapeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shapeRun = useRef(0);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Async work reads the LATEST edit flags through a ref; the state copy is
  // only for rendering. A click cannot act on a stale render's values.
  const editedRef = useRef(edited);
  editedRef.current = edited;

  const mention = useMentionQuery(text, areaRef);

  // The sending account AND its health. Naming an address while the
  // connection is actually broken would promise a send we cannot make, so the
  // chip carries the real state and the actions stay shut until it is fixed.
  useEffect(() => {
    let alive = true;
    fetch("/api/auth/google/status")
      .then((r) => (r.ok ? (r.json() as Promise<{ state?: string; accounts?: { email: string }[] }>) : null))
      .then((s) => {
        if (alive && s?.accounts?.[0]) setAccount({ email: s.accounts[0].email, state: s.state ?? "never" });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const connected = account?.state === "connected";

  useEffect(() => {
    if (open) setTimeout(() => areaRef.current?.focus(), 120);
  }, [open]);

  // The Orbit is shared by the whole product: whatever mood this surface set,
  // it must hand back to idle when it leaves, or the dock orb stays "thinking"
  // over an app that is doing nothing.
  useEffect(
    () => () => {
      if (settleTimer.current) clearTimeout(settleTimer.current);
      orbit.set("idle");
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || mention.active) return;
      // The send confirmation sits above this surface and owns Escape while
      // open; without this the same keypress would cancel the send AND bin
      // the composition behind it.
      if (document.querySelector("[data-send-confirm]")) return;
      if (refineOpen) {
        setRefineOpen(false);
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mention.active, refineOpen, text, body]);

  const wordCount = useMemo(
    () => text.replace(/@\S+/g, "").trim().split(/\s+/).filter(Boolean).length,
    [text],
  );
  const ready = recipients.length > 0 && wordCount >= MIN_WORDS;

  /**
   * Ask the server to turn the intent into a message. The Orbit carries the
   * state — think while the call is in flight, speak as the result lands —
   * so there is no spinner anywhere in this flow.
   */
  const shape = useCallback(
    async (tone?: Tone, force = false) => {
      const run = ++shapeRun.current;
      setShaping(true);
      orbit.set("think");
      try {
        const res = await fetch("/api/compose/shape", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intent: text,
            recipientNames: recipients.map((r) => r.name),
            ...(me?.fullName ? { senderName: me.fullName } : {}),
            ...(tone ? { tone } : {}),
            // Send what is ON SCREEN, not the last machine output — a refine
            // must build on the user's edits, never silently drop them.
            ...(tone && (body || subject) ? { previous: { subject, body } } : {}),
          }),
        });
        if (run !== shapeRun.current) return; // a newer keystroke already won
        if (!res.ok) {
          setNotice(tx.shapeFailed);
          setShaping(false);
          orbit.set("idle");
          return;
        }
        const next = (await res.json()) as Shaped;
        setShaped(next);
        // The user's edits win over an AUTOMATIC re-shape, but an explicit
        // Refine is the user asking for new text — `force` says which it is.
        // Read through refs so a click never acts on a stale render's flags.
        if (force || !editedRef.current.subject) { setSubject(next.subject); setEdited((e) => ({ ...e, subject: false })); }
        if (force || !editedRef.current.body) { setBody(next.body); setEdited((e) => ({ ...e, body: false })); }
        setNotice(null);
        setShaping(false);
        orbit.set("speak");
        orbit.hit();
        if (settleTimer.current) clearTimeout(settleTimer.current);
        settleTimer.current = setTimeout(() => {
          if (run === shapeRun.current) orbit.set("idle");
        }, 2200);
      } catch {
        if (run !== shapeRun.current) return;
        setNotice(tx.shapeFailed);
        setShaping(false);
        orbit.set("idle");
      }
    },
    [text, recipients, body, subject, me?.fullName, tx.shapeFailed],
  );

  // Shape once the intent settles; typing before that only shows "listening".
  useEffect(() => {
    if (shapeTimer.current) clearTimeout(shapeTimer.current);
    // Once a message exists it belongs to the user: shortening the intent box
    // must never delete the finished draft out from under them.
    if (!ready) {
      if (!shaped) setShaped(null);
      return;
    }
    if (edited.body && shaped) return; // don't overwrite a message being edited
    shapeTimer.current = setTimeout(() => void shape(), 700);
    return () => {
      if (shapeTimer.current) clearTimeout(shapeTimer.current);
    };
    // `shape` intentionally excluded: it changes on every keystroke and would
    // restart the debounce forever.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, recipients.length, ready]);

  const onIntentChange = (v: string) => {
    setText(v);
    setNotice(null);
    orbit.set("listen");
    if (listenTimer.current) clearTimeout(listenTimer.current);
    listenTimer.current = setTimeout(() => {
      if (orbit.mood === "listen") orbit.set("idle");
    }, 900);
  };

  const addRecipient = (p: Recipient) => {
    setRecipients((r) => (r.some((x) => x.email === p.email) ? r : [...r, p]));
    setText((t) => mention.replaceWith(t, p.name.split(" ")[0] ?? p.name));
    areaRef.current?.focus();
  };

  const refine = async (tone: Tone) => {
    setRefineOpen(false);
    await shape(tone, true); // explicit request — always adopt the result
  };

  /** Everything that ends up in the Gmail draft, as one comparable string. */
  const draftKey = useCallback(
    () => JSON.stringify([subject.trim(), body, recipients.map((r) => r.email).sort()]),
    [subject, body, recipients],
  );

  /** Save the current message as a real Gmail draft; reuse it if unchanged. */
  const saveDraft = useCallback(async (): Promise<{ draftId: string; threadId: string } | null> => {
    const key = draftKey();
    if (saved && saved.key === key) return { draftId: saved.draftId, threadId: saved.threadId };
    if (!subject.trim()) {
      setNotice(tx.needSubject);
      return null;
    }
    setBusy("saving");
    const result = await saveComposeDraft({
      to: recipients.map((r) => r.email),
      cc: [],
      subject: subject.trim(),
      body,
    });
    setBusy(null);
    if ("error" in result) {
      setNotice(result.error);
      return null;
    }
    setSaved({ ...result, key });
    return result;
  }, [saved, body, subject, recipients, draftKey, tx.needSubject]);

  /** Never bin unsent writing on a stray Escape or backdrop click. */
  const requestClose = () => {
    const hasContent = text.trim().length > 0 || body.trim().length > 0;
    if (hasContent) setConfirmClose(true);
    else onClose();
  };

  const onKeepDraft = async () => {
    if (await saveDraft()) toast(tx.keptAsDraft);
  };

  const onReviewSend = async () => {
    setBusy("preparing");
    const target = await saveDraft();
    setBusy(null);
    if (!target) return;
    orbit.set("doubt"); // Xaviour is asking, and waits
    openSendConfirm({
      draftId: target.draftId,
      threadId: target.threadId,
      onDone: (outcome: SendOutcome) => {
        if (outcome.status === "sent") {
          orbit.set("speak");
          orbit.hit();
          toast(tx.sent);
          setTimeout(() => orbit.set("idle"), 1400);
          onClose();
          return;
        }
        // Failed or uncertain: never claim it was sent. The saved draft id is
        // dead once a send has been attempted, so force a fresh save.
        orbit.set("idle");
        setSaved(null);
        setNotice(outcome.reason);
      },
    });
  };

  // Writing is always allowed; only the Gmail-touching actions need a live
  // connection, so a broken account never blocks composing a message.
  const canAct = ready && !!shaped && recipients.length > 0 && !busy && connected;

  return (
    <>
      <div
        onClick={requestClose}
        className={`absolute inset-0 z-[60] bg-[rgba(247,246,243,.62)] backdrop-blur-[14px] backdrop-saturate-[1.4] transition-opacity duration-[280ms] ${
          open ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={tx.newMessage}
        data-compose-open={open ? "" : undefined}
        className={`absolute left-1/2 top-[7vh] z-[70] flex max-h-[86vh] w-[min(700px,calc(100%-40px))] flex-col overflow-hidden rounded-[24px] border border-[rgba(0,0,0,.035)] bg-white shadow-float transition-all duration-[380ms] ease-spring ${
          open ? "-translate-x-1/2 translate-y-0 scale-100 opacity-100" : "pointer-events-none -translate-x-1/2 translate-y-4 scale-[.985] opacity-0"
        }`}
      >
        <header className="flex items-center gap-2.5 px-[26px] pt-5">
          <Orbit size={40} radiusScale={0.27} />
          <b className="text-[13px] font-[650]">{seedIntent.replyTo ? tx.reply : tx.newMessage}</b>
          {account && !connected ? (
            <a
              href="/api/auth/google/start"
              className="ml-auto inline-flex h-[26px] items-center gap-1.5 rounded-[9px] border border-line bg-paper-2 px-2.5 text-[11.5px] text-amber no-underline hover:bg-white"
            >
              <i className="h-1.5 w-1.5 rounded-full bg-amber" />
              {tx.reconnectToSend}
            </a>
          ) : (
            <span className="ml-auto inline-flex h-[26px] items-center gap-1.5 rounded-[9px] border border-line bg-paper-2 px-2.5 text-[11.5px] text-muted">
              <i className="h-1.5 w-1.5 rounded-full bg-green" />
              {account ? tx.from(account.email) : tx.fromConnected}
            </span>
          )}
          <button
            type="button"
            aria-label={t.common.actions.close}
            onClick={requestClose}
            className="grid h-7 w-7 place-items-center rounded-full bg-black/[.04] text-muted hover:bg-black/[.08] hover:text-ink"
          >
            <svg viewBox="0 0 24 24" className="h-3 w-3 fill-none stroke-current stroke-[2.4]">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>

        <div className="min-h-0 overflow-auto">
          <div className="relative px-[26px] pt-3">
            <textarea
              ref={areaRef}
              value={text}
              onChange={(e) => onIntentChange(e.target.value)}
              onKeyDown={mention.onKeyDown(addRecipient)}
              rows={3}
              placeholder={tx.intentPlaceholder}
              aria-label={tx.intentPlaceholder}
              className="w-full resize-none border-0 bg-transparent text-[16.5px] leading-[1.62] text-ink outline-none placeholder:text-faint"
            />
            <RecipientMenu
              query={mention.query}
              chosen={recipients}
              data={data}
              onPick={addRecipient}
              index={mention.index}
              onIndex={mention.setIndex}
            />
          </div>

          <div className="flex items-center gap-2.5 px-[26px] pb-4">
            <span className="text-[11.5px] text-faint">
              <b className="font-[600] text-muted">@</b> {tx.mentionHint}
            </span>
          </div>

          {shaping && (
            <p className="px-[26px] pb-4 text-[12.5px] text-muted">{tx.shaping}</p>
          )}

          {shaped && !shaping && (
            <div className="mx-[26px] mb-2 animate-[reveal_.5s_var(--spring)] rounded-[18px] border border-line bg-paper-2 p-[22px_26px_18px]">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <span className="text-[11px] tracking-[.06em] text-faint">{tx.to}</span>
                {recipients.map((r) => (
                  <span
                    key={r.email}
                    className="inline-flex h-[27px] items-center gap-[7px] rounded-[10px] border border-line-2 bg-white pl-[3px] pr-[9px] text-[12.5px] font-[600]"
                  >
                    <span className="grid h-5 w-5 place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[8px] font-[600] text-white">
                      {r.initials}
                    </span>
                    {r.name}
                    <em className="not-italic font-normal text-faint">{r.email}</em>
                    <button
                      type="button"
                      aria-label={tx.remove(r.name)}
                      onClick={() => setRecipients((list) => list.filter((x) => x.email !== r.email))}
                      className="text-[11px] text-faint hover:text-ink"
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>

              <input
                value={subject}
                onChange={(e) => {
                  setSubject(e.target.value);
                  setEdited((s) => ({ ...s, subject: true }));
                }}
                aria-label={tx.subject}
                className="w-full border-0 bg-transparent p-0 text-[19px] font-[650] tracking-[-.02em] text-ink outline-none"
              />
              <p className="mb-3.5 mt-0.5 text-[10.5px] text-faint">
                {edited.subject || edited.body
                  ? tx.editedByYou
                  : shaped.source === "model"
                    ? tx.writtenByXaviour
                    : tx.structuredFromWords}
              </p>

              <textarea
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  setEdited((s) => ({ ...s, body: true }));
                }}
                aria-label={tx.message}
                className="min-h-[180px] w-full resize-y border-0 bg-transparent text-[14.5px] leading-[1.66] text-ink-2 outline-none"
              />

              <div className="relative mt-1.5 flex items-center gap-2 border-t border-line pt-3">
                <button
                  type="button"
                  onClick={() => setRefineOpen((o) => !o)}
                  className="inline-flex h-[30px] items-center gap-1.5 rounded-full border border-line bg-white px-[13px] text-[12.5px] text-ink-2 hover:bg-black/[.03]"
                >
                  <b className="font-[600] text-[#2d988f]">✦</b> {tx.refine}
                </button>
                {refineOpen && (
                  <div className="absolute bottom-9 left-0 z-[8] min-w-[190px] rounded-[14px] border border-line-2 bg-white p-1.5 shadow-float">
                    {REFINEMENTS.map((tone) => (
                      <button
                        key={tone}
                        type="button"
                        onClick={() => void refine(tone)}
                        className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left text-[13px] font-[600] hover:bg-blue-soft"
                      >
                        <span className="grid h-6 w-6 place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[10px] text-white">
                          ✦
                        </span>
                        {tx.refinements[tone]}
                      </button>
                    ))}
                  </div>
                )}
                <span className="ml-auto text-[10.5px] text-faint">
                  {tx.structuredNote}
                </span>
              </div>
            </div>
          )}

          {notice && (
            <p className="mx-[26px] mb-3 rounded-[12px] border border-line bg-paper-2 px-3 py-2 text-[12.5px] text-muted">
              {notice}
            </p>
          )}
        </div>

        <footer className="flex items-center gap-2.5 border-t border-line px-[26px] pb-[22px] pt-4">
          {account && !connected ? (
            <>
              {/* The existing OAuth start route — same PKCE/state/session
                  protections, dev client + localhost callback locally. */}
              <a
                href="/api/auth/google/start"
                className="inline-flex h-[42px] items-center rounded-[13px] bg-ink px-[18px] text-[14px] font-[500] text-white no-underline transition-all duration-[220ms] ease-spring hover:-translate-y-px"
              >
                {account.state === "never" ? tx.connectGmail : tx.reconnectGoogle}
              </a>
              <span className="ml-auto text-[12px] text-faint">
                {tx.writingStays}
              </span>
            </>
          ) : (
          <>
          <button
            type="button"
            disabled={!canAct}
            onClick={() => void onKeepDraft()}
            className="h-[42px] rounded-[13px] bg-black/[.05] px-[18px] text-[14px] font-[500] text-ink transition-all duration-[220ms] ease-spring disabled:opacity-40"
          >
            {busy === "saving" ? tx.saving : tx.keepAsDraft}
          </button>
          <button
            type="button"
            disabled={!canAct}
            onClick={() => void onReviewSend()}
            className="h-[42px] rounded-[13px] bg-ink px-[18px] text-[14px] font-[500] text-white transition-all duration-[220ms] ease-spring hover:-translate-y-px disabled:translate-y-0 disabled:opacity-35"
          >
            {busy === "preparing" ? tx.preparing : tx.reviewSend}
          </button>
          <span className="ml-auto text-[12px] text-faint">{tx.nothingSends}</span>
          </>
          )}
        </footer>

        {confirmClose && (
          <div className="absolute inset-0 z-[9] grid place-items-center rounded-[24px] bg-white/85 backdrop-blur-[6px]">
            <div className="w-[min(340px,calc(100%-48px))] rounded-[18px] border border-line bg-white p-5 shadow-float">
              <p className="mb-1 text-[15px] font-[650]">{tx.discardTitle}</p>
              <p className="mb-4 text-[13px] leading-[1.5] text-muted">
                {saved ? tx.discardSaved : tx.discardUnsaved}
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmClose(false)}
                  className="h-9 rounded-[11px] bg-black/[.05] px-4 text-[13px] font-[500]"
                >
                  {tx.keepWriting}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmClose(false);
                    onClose();
                  }}
                  className="h-9 rounded-[11px] bg-ink px-4 text-[13px] font-[500] text-white"
                >
                  {tx.discard}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
