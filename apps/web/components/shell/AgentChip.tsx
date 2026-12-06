"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useLoadStatus, useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";
import { LanguageControl } from "./LanguageControl";
import { FeedbackForm } from "./FeedbackForm";
import { openSheet } from "@/components/ui/Sheet";
import { sectionForSpace } from "@/lib/feedback/payload";
import type { SpaceId } from "./spaces";

/**
 * Header health chip (2026-08-18): the stacked green lights + a quiet label
 * ("Up to date"). Detailed telemetry — working set, indexed count, handled
 * count, last sync — lives in the popover, not in the permanent navigation.
 * Layout/size unchanged from the locked chrome; only the text got quieter.
 */
/** Google connection state from /api/auth/google/status (Phase 1 reconnect UX). */
type GoogleState = "never" | "connected" | "reconnect_required" | "unknown";

export function AgentChip({ active }: { active?: SpaceId } = {}) {
  const { t } = useT();
  const st = t.shell.status;
  const summary = useProviderQuery(useCallback((d: DataProvider) => d.getTodaySummary(), []));
  const load = useLoadStatus();
  const data = useData();
  const [open, setOpen] = useState(false);
  const [googleState, setGoogleState] = useState<GoogleState>("unknown");
  const [accountId, setAccountId] = useState<string | null>(null);
  /** The connected Google address — shown so "Sign out" and "Disconnect" read unambiguously. */
  const [email, setEmail] = useState<string | null>(null);
  // Disconnect is destructive-ish (Google revocation) — two-step in place.
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const signOutRef = useRef<HTMLFormElement>(null);
  /** The full reset (disconnect Google, then sign out) — secondary, two-step, never the default. */
  const [confirmReset, setConfirmReset] = useState(false);

  // Vault-derived connection state; "unknown" (no session / mock mode) keeps
  // the chip exactly as before, so nothing changes for the healthy path.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/google/status")
      .then((r) => (r.ok ? (r.json() as Promise<{ state: GoogleState; accounts?: { accountId: string; email?: string }[] }>) : null))
      .then((s) => {
        if (cancelled || !s?.state) return;
        setGoogleState(s.state);
        setAccountId(s.accounts?.[0]?.accountId ?? null);
        setEmail(s.accounts?.[0]?.email ?? null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open]); // re-checked whenever the popover opens

  const disconnect = useCallback(async (thenSignOut = false) => {
    if (!accountId || disconnecting) return;
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      const res = await fetch("/api/auth/google/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      if (res.ok) {
        // "Sign out and disconnect": the Google grant is revoked FIRST (above),
        // then the Xaviour session ends — a full reset back to the sign-in
        // screen. Plain disconnect keeps the session; the root resolves the
        // new state (Reconnect screen) on reload.
        if (thenSignOut) { signOutRef.current?.requestSubmit(); return; }
        window.location.assign("/");
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setDisconnectError(data.error ?? st.disconnectFailed);
    } catch {
      setDisconnectError(st.disconnectFailed);
    } finally {
      setDisconnecting(false);
      setConfirmDisconnect(false);
    }
  }, [accountId, disconnecting, st]);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // Connection problems outrank sync health: a disconnected Google account
  // must be visible (and fixable) from the permanent chrome.
  const needsGoogle = googleState === "never" || googleState === "reconnect_required" || load.phase === "reconnect";
  // The request lifecycle outranks the snapshot's own health: a snapshot we could not fetch, or one
  // the server is still building, must never read as "Up to date".
  const transport = load.phase === "error" ? st.cantReach : load.phase === "loading" ? st.loading : load.phase === "cold" ? st.firstSync : load.phase === "syncing" ? st.refreshing : null;
  const health = load.phase === "error" || load.phase === "failed" ? "issue" : load.phase === "cold" || load.phase === "syncing" || load.phase === "loading" ? "indexing" : (summary?.health ?? "up_to_date");
  const label = needsGoogle
    ? (googleState === "never" ? st.googleNotConnected : st.googleDisconnected)
    : (transport ?? summary?.healthLabel ?? st.upToDate);
  const dot = needsGoogle ? "bg-amber" : health === "issue" ? "bg-amber" : health === "indexing" ? "bg-blue" : "bg-green";
  const retryLine = load.phase === "error" || load.phase === "failed"
    ? [`${load.reason ?? st.requestFailed}${load.retryInMs ? st.retryingIn(Math.ceil(load.retryInMs / 1000)) : ""}`]
    : [];
  const details = [...retryLine, ...(summary?.statusDetail ?? (summary ? [summary.agentStatus, st.handledQuietly(summary.handledQuietly)] : []))];

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={st.chipAria(label)}
        onClick={() => setOpen((o) => !o)}
        className="flex h-[var(--chrome-chip-h)] items-center gap-[9px] rounded-[13px] border border-line bg-white/62 px-[13px] shadow-[0_1px_2px_rgba(22,24,29,.025)] transition-all duration-[220ms] ease-spring hover:-translate-y-px hover:bg-white"
      >
        <span className="flex">
          {[0, 1, 2, 3].map((i) => (
            <i key={i} className={`box-content h-2 w-2 rounded-full border-2 border-white ${dot} ${i > 0 ? "-ml-[3px]" : ""}`} />
          ))}
        </span>
        <span className="text-[length:var(--chrome-chip-sub)] font-[600] text-ink-2">{label}</span>
      </button>
      {open && (
        <div role="dialog" aria-label={st.dialogAria} className="absolute right-0 top-[calc(100%+8px)] z-50 w-[260px] rounded-[14px] border border-line bg-white p-[12px_14px] text-[12.5px] leading-[1.5] text-ink-2 shadow-[0_2px_8px_rgba(20,20,30,.08),0_20px_50px_rgba(20,20,30,.14)]">
          <div className="mb-[6px] flex items-center gap-2 text-[13px] font-[600] text-ink"><i className={`h-2 w-2 rounded-full ${dot}`} />{label}</div>
          {needsGoogle ? (
            <>
              <p className="m-0 mb-[10px] text-muted">
                {googleState === "never"
                  ? st.linkPrompt
                  : st.reauthPrompt}
              </p>
              {/* Same trusted OAuth entry as first connect — state+PKCE+session bound. */}
              <a
                href="/api/auth/google/start"
                className="inline-flex h-8 items-center rounded-[10px] bg-ink px-[14px] text-[12.5px] font-[600] text-white no-underline transition-opacity hover:opacity-90"
              >
                {googleState === "never" ? st.connectGoogle : st.reconnectGoogle}
              </a>
            </>
          ) : (
            <>
              {details.length === 0 && <p className="m-0 text-muted">{load.phase === "loading" ? st.loading : st.noDetails}</p>}
              {details.map((line) => (<p key={line} className="m-0">{line}</p>))}
              {(load.phase === "error" || load.phase === "failed" || load.phase === "cold" || load.phase === "syncing") && (
                <button type="button" onClick={() => void data.refresh()} className="mt-[8px] inline-flex h-7 items-center rounded-[9px] border border-line bg-white px-[10px] text-[12px] font-[600] text-ink hover:opacity-80">
                  {load.phase === "error" || load.phase === "failed" ? st.tryAgainNow : st.checkNow}
                </button>
              )}
              {googleState === "connected" && accountId && (
                <div className="mt-[10px] border-t border-line pt-[8px]">
                  {confirmDisconnect ? (
                    <div className="flex items-center gap-2">
                      <span className="text-muted">{st.disconnectConfirm}</span>
                      <button type="button" disabled={disconnecting} onClick={() => void disconnect()} className="font-[600] text-red disabled:opacity-50">
                        {disconnecting ? st.disconnecting : st.yesDisconnect}
                      </button>
                      <button type="button" disabled={disconnecting} onClick={() => setConfirmDisconnect(false)} className="text-muted">{t.common.actions.cancel}</button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setConfirmDisconnect(true)} className="text-muted hover:text-ink">
                      {st.disconnectGoogle}
                    </button>
                  )}
                  {disconnectError && <p className="m-0 mt-[6px] text-red">{disconnectError}</p>}
                </div>
              )}
            </>
          )}
          {/* Settings: the user's Xaviour language (Automatic / English / Español). */}
          {/* Early access: testers report bugs / ideas from where they are (section captured only with consent). */}
          <button
            type="button"
            onClick={() => { setOpen(false); openSheet({ title: t.feedback.title, subtitle: t.feedback.subtitle, node: <FeedbackForm section={sectionForSpace(active)} /> }); }}
            className="mt-[10px] block w-full border-t border-line pt-[8px] text-left text-[12.5px] font-[600] text-ink-2 hover:text-ink"
          >
            {t.feedback.entry}
          </button>
          <LanguageControl />
          {googleState !== "unknown" && (
            // Session control, kept apart from the Google connection above:
            // Sign out ends the Xaviour session (POST, server clears the cookie
            // and returns the sign-in screen); Disconnect only removes Google.
            <form ref={signOutRef} method="POST" action="/api/auth/logout" className="mt-[10px] border-t border-line pt-[8px]">
              <div className="flex items-center justify-between">
                <span className="truncate pr-2 text-[11.5px] text-faint" title={email ?? undefined}>{email ?? st.signedIn}</span>
                <button type="submit" className="flex-none text-[12.5px] font-[600] text-ink-2 hover:text-ink">{st.signOut}</button>
              </div>
              {googleState === "connected" && accountId && (
                <div className="mt-[6px] text-[11.5px]">
                  {confirmReset ? (
                    <span className="flex items-center gap-2">
                      <span className="text-muted">{st.resetConfirm}</span>
                      <button type="button" disabled={disconnecting} onClick={() => void disconnect(true)} className="font-[600] text-red disabled:opacity-50">{disconnecting ? st.working : st.yes}</button>
                      <button type="button" disabled={disconnecting} onClick={() => setConfirmReset(false)} className="text-muted">{t.common.actions.cancel}</button>
                    </span>
                  ) : (
                    <button type="button" onClick={() => setConfirmReset(true)} className="text-faint hover:text-ink">{st.signOutAndDisconnect}</button>
                  )}
                </div>
              )}
            </form>
          )}
          {/* Public notices stay reachable from the account surface (Google OAuth verification). */}
          <p className="m-0 mt-[8px] text-[11px] text-faint">
            <a href="https://xaviour.ai/privacy" target="_blank" rel="noopener noreferrer" className="hover:text-ink">{st.privacy}</a>
            {" · "}
            <a href="https://xaviour.ai/google-data" target="_blank" rel="noopener noreferrer" className="hover:text-ink">{st.googleData}</a>
          </p>
        </div>
      )}
    </div>
  );
}
