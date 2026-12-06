"use client";

/**
 * Root-level host for the compose canvas and the send confirmation.
 *
 * Both must render from the APP ROOT, not from the surface that opened them:
 * the space track carries a transform and the sheet carries a backdrop-filter,
 * and either one turns `position: fixed` into "fixed relative to that box" —
 * which is how a full-screen confirmation ends up trapped inside a 480px
 * panel. Hosting them here is what makes them cover the app.
 *
 * The open/close surface is a module bus (same pattern as Sheet/Toast), so any
 * component — the dock, a reply panel, a person card, Ask — can start a
 * composition without importing the composer or knowing where it lives.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { setPanelOpen } from "@/components/ui/panelState";
import { ComposeCanvas, type ComposeIntent } from "./ComposeCanvas";
import { SendConfirm } from "./SendConfirm";
import type { SendOutcome } from "@/lib/actions/client";

type ConfirmRequest = {
  draftId: string;
  threadId: string;
  onDone: (outcome: SendOutcome) => void;
};

let openComposeFn: ((intent?: ComposeIntent) => void) | null = null;
let closeComposeFn: (() => void) | null = null;
let openConfirmFn: ((req: ConfirmRequest) => void) | null = null;

/**
 * Start a composition. Every entry point — dock, `C`, reply, People, Ask —
 * calls this one function; `intent` pre-fills the canvas without changing it.
 */
export function openCompose(intent?: ComposeIntent): void {
  openComposeFn?.(intent);
}

export function closeCompose(): void {
  closeComposeFn?.();
}

/**
 * Ask for a send confirmation from anywhere. Rendering it here (rather than
 * inside the caller) is what keeps it from being clipped by a transformed or
 * blurred ancestor.
 */
export function openSendConfirm(req: ConfirmRequest): void {
  openConfirmFn?.(req);
}

export function ComposeHost() {
  const [intent, setIntent] = useState<ComposeIntent | null>(null);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    setPanelOpen("compose", false);
    // Drop the draft state after the exit transition so a reopen starts clean
    // — unlike the sheet, a composer must never resurrect yesterday's message.
    setTimeout(() => setIntent(null), 420);
  }, []);

  useEffect(() => {
    openComposeFn = (next) => {
      setIntent(next ?? {});
      setOpen(true);
      setPanelOpen("compose", true);
    };
    closeComposeFn = close;
    openConfirmFn = (req) => setConfirm(req);
    return () => {
      openComposeFn = null;
      closeComposeFn = null;
      openConfirmFn = null;
    };
  }, [close]);

  let confirmNode: ReactNode = null;
  if (confirm) {
    confirmNode = (
      <SendConfirm
        draftId={confirm.draftId}
        threadId={confirm.threadId}
        onDone={(outcome) => {
          const done = confirm.onDone;
          setConfirm(null);
          done(outcome);
        }}
        onCancel={() => setConfirm(null)}
      />
    );
  }

  return (
    <>
      {intent !== null && <ComposeCanvas key={open ? "open" : "closed"} open={open} intent={intent} onClose={close} />}
      {confirmNode}
    </>
  );
}
