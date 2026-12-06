/**
 * Root layout. The language is resolved HERE, on the server, by the one resolver
 * (server/i18n/resolve.ts: explicit choice → browser → mailbox → English), so
 * <html lang> and the first paint are already right — the client never guesses.
 */
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { getSessionProvider } from "@/server/identity";
import { resolveRequestLocale } from "@/server/i18n/resolve";
import { LocaleProvider } from "@/lib/i18n/client";
import "./globals.css";

export const metadata: Metadata = {
  title: "Xaviour — Decisions, not email",
  description: "AI email agent. You read outcomes, never raw mail.",
};

// The language depends on the session and the request's Accept-Language: never prerendered.
export const dynamic = "force-dynamic";

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const cookieHeader = (await cookies()).toString() || null;
  const user = await getSessionProvider().fromCookieHeader(cookieHeader).catch(() => null);
  const resolved = await resolveRequestLocale(user, (await headers()).get("accept-language"));
  return (
    // suppressHydrationWarning: the sign-in screen marks <html data-xg="done"> before React starts (access-gate.tsx),
    // so a browser that has seen the entrance never sees it flash. It covers this one element's attributes only.
    <html lang={resolved.locale} suppressHydrationWarning>
      <body>
        <LocaleProvider value={resolved}>{children}</LocaleProvider>
      </body>
    </html>
  );
}
