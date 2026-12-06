/**
 * The application entry — every state decided SERVER-SIDE, no client redirect,
 * no flash. The five production states, in order:
 *
 *   1. no Xaviour session             → Continue with Google (invite-only, or open beta under the cap)
 *   2. Google identity not invited    → same screen, denial notice (no session)
 *   3. session, no LIVE connection    → Connect / Reconnect Gmail & Calendar
 *      (never connected, disconnected in Xaviour, or revoked at Google —
 *      the stored grant is validated against Google before it is trusted)
 *   4. session + live connection      → the application
 * (The pre-launch site password gate was retired 2026-09-02: the server-side
 * invited_emails allowlist is the only admission control, fail-closed.)
 *
 * Sessions come exclusively from the Google sign-in callback's allowlist
 * check (prod) or the dev provider (local) — one identity boundary, no
 * second auth system. A connection that is not live (disconnected here, or
 * revoked at Google) renders the Reconnect screen, never the app shell.
 */
import { cookies } from "next/headers";
import { getSessionProvider } from "@/server/identity";
import { getVault } from "@/server/vault";
import { getBroker } from "@/server/google/accountContext";
import { resolveLiveConnection } from "@/server/identity/connectionState";
import { AppShell } from "@/components/shell/AppShell";
import { AccessGate, ConnectOnboarding } from "./access-gate";

// Cookie-dependent and private — never statically prerendered or shared-cached.
export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ signin?: string; connect?: string }>;
}) {
  const cookieHeader = (await cookies()).toString() || null;

  const user = await getSessionProvider().fromCookieHeader(cookieHeader);
  if (!user) {
    const { signin } = await searchParams;
    // Open beta (25 Nov 2026): the wording follows the same setting the sign-in callback obeys (earlyAccess.ts), so
    // the screen never says "invite-only" while sign-ups are open, or welcomes people the gate would refuse.
    const open = process.env.XAVIOUR_EARLY_ACCESS_INVITE_ONLY !== "on";
    return <AccessGate open={open} notice={signin === "full" ? "full" : signin === "denied" ? "denied" : signin === "error" ? "error" : undefined} />;
  }

  // Mock-data development only (never production): the smokes have a dev session and no Google account to check.
  if (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_DATA_SOURCE === "mock") return <AppShell />;
  // Same live check as the sign-in callback (see connectionState.ts). A user
  // who is ALREADY signed in and lost the grant — revoked at Google, or
  // disconnected here — gets the Reconnect recovery page; a fresh sign-in
  // never lands here because the callback sends it straight to data OAuth.
  const vault = await getVault();
  const broker = await getBroker();
  const state = await resolveLiveConnection(user, {
    listAccounts: (u) => vault.listAccounts(u),
    accessTokenFor: (a) => broker.accessTokenFor(a),
  });
  const { connect } = await searchParams;
  if (state !== "connected") {
    return <ConnectOnboarding mode={state === "never" ? "connect" : "reconnect"} notice={connect === "error" ? "error" : undefined} />;
  }
  return <AppShell />;
}
