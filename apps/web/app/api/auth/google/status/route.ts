/**
 * Connection status for the signed-in user — powers the header chip's
 * Connect / Reconnect UX. Vault-derived only: no Google call, no token
 * material, no scopes listing (that stays in the dev-only /scopes route).
 * States: never | connected | reconnect_required.
 */
import { NextResponse } from "next/server";
import { getSessionProvider } from "@/server/identity";
import { connectionStateOf, getVault } from "@/server/vault";

export async function GET(request: Request) {
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  const accounts = await (await getVault()).listAccounts(user);
  return NextResponse.json({
    state: connectionStateOf(accounts),
    accounts: accounts.map((a) => ({
      accountId: a.id,
      email: a.email,
      reconnectRequired: Boolean(a.revokedAt ?? a.reconnectRequiredAt),
    })),
  });
}
