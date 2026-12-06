/**
 * GET /api/v1/world — the connected-provider view for the phone.
 *
 * Reports CONNECTION HEALTH only: whether Xaviour can still reach the account,
 * and which capabilities the granted scopes actually cover. It never reports
 * what the user has permitted — that is XaviourAuthority, evaluated separately.
 * No token, refresh token or raw scope string crosses this boundary.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { capabilitiesOf, getVault } from "@/server/vault";
import { withRequestLocale } from "@/server/i18n/context";

async function handleGET(request: Request) {
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  const accounts = await (await getVault()).listAccounts(user);
  return NextResponse.json({
    providers: accounts.map((a) => {
      const caps = capabilitiesOf(a);
      const state = a.revokedAt
        ? "disconnected"
        : a.reconnectRequiredAt || !a.encryptedRefreshToken
          ? "attentionRequired"
          : "connected";
      return {
        id: "googleMail",
        accountLabel: a.email,
        state,
        reason: a.revokedAt
          ? "Access was revoked in your Google account."
          : a.reconnectRequiredAt
            ? "Google needs you to reconnect."
            : null,
        capabilities: { gmail: caps.gmail, calendar: caps.calendarEvents },
      };
    }),
  });
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): replies, moments and drafts follow it. */
export async function GET(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handleGET(request));
}
