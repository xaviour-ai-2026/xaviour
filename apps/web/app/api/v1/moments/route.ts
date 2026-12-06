/**
 * GET /api/v1/moments — reconciled situations for the native client.
 *
 * Returns {status, moments}: the connection's health, and zero or one Moment.
 * A missing or unhealthy Google connection is a 200 with an explicit status,
 * not an error — the phone renders a real reconnect state rather than a
 * failure, and can tell "nothing needs you" apart from "I cannot see anything".
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { getVault } from "@/server/vault";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { buildTomorrowMoment, type MomentsResponse } from "@/server/mobile/moments";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { withRequestLocale } from "@/server/i18n/context";

async function handleGET(request: Request) {
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) {
    // Distinguish "never connected" from "connected but now broken", because
    // the two ask the user for completely different things.
    const accounts = await (await getVault()).listAccounts(user);
    const broken = accounts.find((a) => a.reconnectRequiredAt || a.revokedAt);
    const body: MomentsResponse = {
      status: broken
        ? {
            connection: "attentionRequired",
            accountLabel: broken.email,
            reason: broken.revokedAt
              ? "Access to this Google account was revoked. Reconnect to continue."
              : "Google needs you to reconnect this account.",
          }
        : { connection: "disconnected", accountLabel: null, reason: "No Google account is connected yet." },
      moments: [],
    };
    return NextResponse.json(body);
  }

  try {
    const moment = await buildTomorrowMoment(user, ctx);
    const body: MomentsResponse = {
      status: { connection: "connected", accountLabel: ctx.account.email, reason: null },
      moments: moment ? [moment] : [],
    };
    return NextResponse.json(body);
  } catch (err) {
    // A token that died between resolution and use lands here. Surface it as a
    // reconnect state rather than a 500 the phone cannot act on.
    const raw = err instanceof Error ? err.message : "";
    // A Gmail quota refusal is also a 403 but is NOT a credential problem:
    // telling the user to reconnect would send them through consent for
    // nothing. Only auth-shaped failures become a reconnect state.
    const rateLimited = /rateLimit|quota|429/i.test(raw);
    const reconnect = !rateLimited && /reconnect|invalid_grant|401|403/i.test(raw);
    if (!reconnect) logInternalError("api/v1/moments", err); // never echoed to the client (F-05)
    const body: MomentsResponse = {
      status: {
        connection: reconnect ? "attentionRequired" : "connected",
        accountLabel: ctx.account.email,
        reason: reconnect
          ? "Google needs you to reconnect this account."
          : rateLimited
            ? "Google is rate-limiting reads right now. Try again in a minute."
            : "Could not reach Google.",
      },
      moments: [],
    };
    return NextResponse.json(body, { status: reconnect ? 200 : 502 });
  }
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): replies, moments and drafts follow it. */
export async function GET(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handleGET(request));
}
