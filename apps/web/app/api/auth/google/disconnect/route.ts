/**
 * Disconnect a Google account: ownership-checked, revokes at Google first,
 * destroys local token material only on success. A failed remote revocation
 * is reported honestly (and recorded on the row) — never claimed as done.
 * POST {"accountId": "..."} — POST because it is a state-changing action.
 */
import { NextResponse } from "next/server";
import { getSessionProvider } from "@/server/identity";
import { getVault } from "@/server/vault";
import { getBroker } from "@/server/google/accountContext";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";

export async function POST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  let accountId: string;
  try {
    const body = (await request.json()) as { accountId?: string };
    if (!body.accountId) throw new Error("accountId required");
    accountId = body.accountId;
  } catch {
    return NextResponse.json({ error: "Body must be {accountId}." }, { status: 400 });
  }
  try {
    const result = await (await getVault()).disconnect(user, accountId);
    (await getBroker()).evict(accountId); // memory token gone either way
    if (!result.ok) {
      return NextResponse.json(
        { error: "Google revocation failed — connection NOT fully disconnected. Retry.", detail: result.detail },
        { status: 502 },
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    logInternalError("api/auth/google/disconnect", err);
    return NextResponse.json(
      internalErrorBody(),
      { status: 400 },
    );
  }
}
