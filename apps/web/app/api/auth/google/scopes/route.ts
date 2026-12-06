/**
 * Connection status (dev-only): the session user's connected Google accounts
 * with PERSISTED granted scopes and derived capabilities — read from the
 * vault, no Google call, no token material in the response.
 */
import { NextResponse } from "next/server";
import { getSessionProvider } from "@/server/identity";
import { getVault, capabilitiesOf } from "@/server/vault";

export async function GET(request: Request) {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  const accounts = await (await getVault()).listAccounts(user);
  return NextResponse.json({
    user: user.userId,
    accounts: accounts.map((a) => ({
      accountId: a.id,
      email: a.email,
      googleSub: a.googleSub,
      grantedScopes: a.grantedScopes,
      capabilities: capabilitiesOf(a),
      connectedAt: a.connectedAt,
      revokedAt: a.revokedAt,
      reconnectRequiredAt: a.reconnectRequiredAt,
      lastRefreshOkAt: a.lastRefreshOkAt,
    })),
  });
}
