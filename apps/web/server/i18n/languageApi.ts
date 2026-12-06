/**
 * The Settings language control: POST /api/data {method:"setLanguage", args:["auto"|"en"|"es"]}.
 *
 * Identity is the session user (never the body); the only accepted values are
 * the three control choices, so nothing free-form is ever stored. After saving,
 * the cached snapshot is rebuilt in the new language right away (an explicit
 * change is the one case that may force a sync) and the resolved locale is
 * returned so the page can re-render without a guess.
 */
import { NextResponse } from "next/server";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { writeLanguagePreference } from "../identity/preferences";
import { isLanguageChoice, parseAcceptLanguage } from "../../lib/i18n/locale";
import { runWithLocale } from "./context";
import { resolveRequestLocale } from "./resolve";

export async function setLanguage(request: Request, user: AuthenticatedUser, ctx: GoogleAccountContext | null, raw: string): Promise<Response> {
  if (!isLanguageChoice(raw)) return NextResponse.json({ error: "invalid_language" }, { status: 400 });
  const accept = request.headers.get("accept-language");
  await writeLanguagePreference(user, raw, parseAcceptLanguage(accept));
  const resolved = await resolveRequestLocale(user, accept);
  if (ctx) {
    const store = await import("../pipeline/store");
    await runWithLocale(resolved, () => store.getSnapshotNonBlocking(user, ctx, true));
  }
  return NextResponse.json(resolved, { headers: { "Cache-Control": "no-store" } });
}
