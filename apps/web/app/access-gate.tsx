"use client";

/**
 * The unauthenticated faces of app.xaviour.ai — all rendered SERVER-SIDE in
 * place of the application, so no shell, navigation, or product state ever
 * reaches a browser that has not passed the gates.
 *
 * Stages: AccessGate (invite-only Google sign-in) and ConnectOnboarding
 * (transparent Gmail/Calendar connection disclosure). Neither reveals whether
 * any account exists; admission is the server-side invited_emails allowlist.
 *
 * Visual language (Phase 2, 2026-09-02): the product's own light ground —
 * porcelain/mist tones from the design tokens, ink text, one blue accent —
 * with the real Xaviour mark top-left and the Orbit as the living presence.
 * Inline styles on purpose: these screens must carry zero app CSS. The Orbit
 * is the app's own canvas component (client-only, draws nothing during SSR).
 * A client component only to read the layout's resolved language via useT();
 * it is still server-rendered in place of the app (props are plain strings).
 *
 * The entrance (25 Nov 2026): the sign-in screen arrives in a short sequence,
 * about 3.5 s in all and unhurried: the Orbit, a typed "Hello." that lingers,
 * then the name, the tagline, and last the button. It is CSS only and starts from the server's own HTML, so
 * there is no flash and nothing waits for JavaScript. It never stands in anyone's
 * way: the button is in the page and can be pressed from the first moment; a
 * tap or a key finishes the sequence at once; a browser that has seen it before
 * (one localStorage flag, no cookie), a "reduce motion" setting, or a notice
 * after a failed sign-in shows the finished screen immediately. Adding ?hello
 * to the address plays it again.
 *
 * Incoming mail (25 Nov 2026): small outline envelopes drift in from around the
 * Orbit and are taken into it: a handful during the entrance, then one every few
 * seconds while the screen rests. They are plain CSS on seven small SVGs, cannot
 * be clicked, and do not appear at all under "reduce motion". The mark top-left
 * is now the orb as well (brand/orb-mark.svg), so header and centre match.
 */
import type React from "react";
import { useEffect } from "react";
import { useT } from "@/lib/i18n/client";
import { Orbit } from "@/lib/orbit/useOrbit";

// ── shared palette: tokens.css values, inlined (no app stylesheet here) ──
const INK = "#0e1014";
const INK_2 = "#30343b";
const MUTED = "#5f646d";
const LINE = "rgba(14,16,20,.075)";
const BLUE = "#1265f2";

const page: React.CSSProperties = {
  minHeight: "100dvh",
  display: "grid",
  gridTemplateRows: "auto 1fr",
  background:
    "radial-gradient(ellipse 70% 50% at 50% -10%, rgba(18,101,242,.10), transparent 60%)," +
    "radial-gradient(ellipse 60% 45% at 90% 110%, rgba(18,101,242,.06), transparent 60%)," +
    "linear-gradient(180deg, #fbfcfa 0%, #f7f8f5 60%, #eef1ee 100%)",
  color: INK,
  fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", Inter, "Segoe UI", sans-serif',
};
const topbar: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "0.7rem",
  padding: "1.1rem 1.5rem",
};
const brandName: React.CSSProperties = { fontSize: "1.05rem", fontWeight: 730, letterSpacing: "-0.02em", lineHeight: 1.15 };
const brandSub: React.CSSProperties = { fontSize: "0.7rem", color: MUTED, letterSpacing: "0.02em" };
const center: React.CSSProperties = { display: "grid", placeItems: "center", padding: "0.5rem 1.25rem 2.5rem" };
const box: React.CSSProperties = { textAlign: "center", width: "100%", maxWidth: "24rem" };
const heading: React.CSSProperties = { fontSize: "2rem", fontWeight: 730, letterSpacing: "-0.03em", margin: "0.35rem 0 0.25rem", lineHeight: 1.1 };
const tagline: React.CSSProperties = { fontSize: "1.05rem", fontWeight: 550, color: INK_2, margin: 0 };
const sub: React.CSSProperties = { fontSize: "0.9rem", color: INK_2, lineHeight: 1.65 };
const quiet: React.CSSProperties = { fontSize: "0.8rem", color: MUTED };
const foot: React.CSSProperties = { marginTop: "2.25rem", fontSize: "0.78rem", textAlign: "center" };
const footLink: React.CSSProperties = { color: MUTED, textDecoration: "none" };
const dot: React.CSSProperties = { color: "#b9bec5", margin: "0 0.5rem" };
const primary: React.CSSProperties = {
  display: "inline-block",
  width: "100%",
  padding: "0.78rem",
  borderRadius: "0.8rem",
  border: "none",
  background: INK,
  color: "#ffffff",
  fontWeight: 620,
  fontSize: "0.92rem",
  cursor: "pointer",
  textDecoration: "none",
  textAlign: "center",
  boxSizing: "border-box",
  boxShadow: "inset 0 1px 1px rgba(255,255,255,.12), 0 8px 22px rgba(14,16,20,.16)",
};
const card: React.CSSProperties = {
  border: `1px solid ${LINE}`,
  background: "rgba(255,255,255,.72)",
  borderRadius: "1rem",
  padding: "1.05rem 1.2rem",
  marginTop: "0.9rem",
  boxShadow: "0 1px 2px rgba(22,24,29,.025)",
};
const cardTitle: React.CSSProperties = { fontSize: "0.68rem", fontWeight: 680, letterSpacing: "0.09em", color: BLUE, marginBottom: "0.5rem" };
const li: React.CSSProperties = { fontSize: "0.83rem", color: INK_2, lineHeight: 1.7, listStyle: "disc" };

/** The orb mark, top-left, on every gate stage: the same presence as the Orbit in the centre, drawn still. */
const Brand = () => (
  <header style={topbar}>
    <a href="https://xaviour.ai" style={{ display: "flex", alignItems: "center", gap: "0.7rem", textDecoration: "none", color: INK }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/orb-mark.svg" width={42} height={42} alt="" />
      <span style={{ display: "flex", flexDirection: "column" }}>
        <b style={brandName}>Xaviour</b>
        <span style={brandSub}>COMMUNICATION OS</span>
      </span>
    </a>
  </header>
);

const Footer = ({ googleData }: { googleData?: boolean }) => {
  const tx = useT().t.access.footer;
  return (
    <p style={foot}>
      <a href="https://xaviour.ai" style={footLink}>xaviour.ai</a>
      <span style={dot}>·</span>
      <a href="https://xaviour.ai/privacy" style={footLink}>{tx.privacy}</a>
      <span style={dot}>·</span>
      <a href="https://xaviour.ai/terms" style={footLink}>{tx.terms}</a>
      {googleData ? (
        <>
          <span style={dot}>·</span>
          <a href="https://xaviour.ai/google-data" style={footLink}>{tx.googleData}</a>
        </>
      ) : null}
    </p>
  );
};

/** The Orbit above the heading: alive, not decorative — same engine and mood as inside the product.
 *  On the sign-in screen it is about 104px across (26 Nov 2026) with a slow glow behind it. */
/** One small outline envelope. `x`,`y` are where it starts (px from the Orbit's centre), `r` its tilt, `d` its delay. */
const Mail = ({ x, y, r, d, idle }: { x: number; y: number; r: number; d: number; idle?: boolean }) => (
  <svg className={idle ? "xg-mail xg-idle" : "xg-mail xg-burst"} aria-hidden="true" viewBox="0 0 20 15" width={20} height={15}
    style={{ "--x": `${x}px`, "--y": `${y}px`, "--r": `${r}deg`, "--d": `${d}s` } as React.CSSProperties}>
    <rect x="1" y="1" width="18" height="13" rx="2.6" fill="rgba(255,255,255,.55)" stroke="currentColor" strokeWidth="1.3" />
    <path d="M2.2 3 10 8.8 17.8 3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
// Where the envelopes come from. The entrance sends four while "Hello." is typed; afterwards three take turns, one every 3.5 s.
const BURST = [{ x: -168, y: -34, r: -14, d: 0.5 }, { x: 172, y: 18, r: 12, d: 0.85 }, { x: -120, y: 92, r: 9, d: 1.25 }, { x: 132, y: -86, r: -8, d: 1.6 }];
const IDLE = [{ x: 176, y: -40, r: 10, d: 4.2 }, { x: -172, y: 44, r: -11, d: 7.7 }, { x: 96, y: 104, r: -7, d: 11.2 }];

const Presence = ({ burst }: { burst?: boolean }) => (
  <div className="xg-pres" style={{ display: "grid", placeItems: "center" }}>
    <div style={{ position: "relative", display: "grid", placeItems: "center" }}>
      <span className="xg-glow" aria-hidden="true" />
      {burst ? BURST.map((m) => <Mail key={m.d} {...m} />) : null}
      {IDLE.map((m) => <Mail key={m.d} {...m} idle />)}
      <div style={{ position: "relative" }}><Orbit size={280} height={236} radiusScale={0.22} centerScale={0.56} particles={46} /></div>
    </div>
  </div>
);
// The sign-in screen's own, larger type and air (the Connect screen keeps the compact styles above).
const gateBox: React.CSSProperties = { ...box, maxWidth: "27rem" };
const gateHeading: React.CSSProperties = { ...heading, fontSize: "clamp(2.5rem, 7vw, 3rem)", letterSpacing: "-0.045em", lineHeight: 1.05, margin: "0.2rem 0 0" };
const gateTagline: React.CSSProperties = { ...tagline, fontSize: "1.25rem", fontWeight: 520, letterSpacing: "-0.012em", marginTop: "0.9rem" };
const gateButton: React.CSSProperties = { ...primary, padding: "1rem", fontSize: "1rem", borderRadius: "0.95rem" };

/**
 * The entrance, as plain CSS. Each piece has its own start time (seconds) and ends where the static screen is, so
 * the finished state is exactly the screen as it was before. `data-xg="done"` on <html> (seen before, or a tap or key)
 * and "reduce motion" both jump to that finished state. The greeting and the name share one grid cell, so nothing moves.
 */
const SEEN_KEY = "xav-hello";
const EASE = "cubic-bezier(.16,1,.3,1)";   // a long, soft ease-out: quick to appear, slow to settle
const ENTRANCE_CSS = `
.xg-in{animation:xg-rise .7s ${EASE} both;animation-delay:var(--d,0s)}
.xg-orb{animation:xg-orb 1.3s ${EASE} both}
.xg-stack{display:grid}.xg-stack>*{grid-area:1/1}
.xg-hello{animation:xg-out .5s ease-out 1.9s both}
.xg-hello i{font-style:normal;opacity:0;animation:xg-type .12s ease-out both;animation-delay:calc(.55s + var(--i)*.11s)}
.xg-hello b{display:inline-block;width:2px;height:.82em;margin-left:4px;border-radius:1px;background:currentColor;vertical-align:-.04em;animation:xg-caret .7s steps(1) .35s 2 both}
.xg-wipe{animation:xg-wipe .8s ${EASE} 2.35s both}
@keyframes xg-rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
@keyframes xg-orb{from{opacity:0;transform:scale(.8)}to{opacity:1;transform:none}}
@keyframes xg-type{to{opacity:1}}
@keyframes xg-caret{0%{opacity:1}50%{opacity:0}100%{opacity:1}}
@keyframes xg-out{to{opacity:0;transform:translateY(-8px);visibility:hidden}}
@keyframes xg-wipe{from{opacity:0;clip-path:inset(0 100% 0 0)}to{opacity:1;clip-path:inset(0 0 0 0)}}
html[data-xg="done"] .xg *:not(.xg-glow):not(.xg-idle){animation:none!important}
html[data-xg="done"] .xg-hello{display:none}
.xg-still .xg-hello{display:none}
@media (prefers-reduced-motion:reduce){.xg *{animation:none!important}.xg-hello{display:none}}
`;
/** The slow glow behind the Orbit: it breathes on every visit (the entrance or not), and stands still under "reduce motion". */
const GLOW_CSS = `
.xg-glow{position:absolute;inset:8% 14%;border-radius:50%;pointer-events:none;background:radial-gradient(closest-side,rgba(18,101,242,.20),rgba(140,151,255,.10) 55%,transparent 75%);filter:blur(14px);animation:xg-breathe 7s ease-in-out infinite}
@keyframes xg-breathe{0%,100%{opacity:.55;transform:scale(.94)}50%{opacity:1;transform:scale(1.06)}}
@media (prefers-reduced-motion:reduce){.xg-glow{animation:none}}
.xg-mail{position:absolute;left:50%;top:56%;margin:-7.5px 0 0 -10px;color:#8793c9;opacity:0;pointer-events:none;will-change:transform,opacity}
.xg-burst{animation:xg-mail 1.5s cubic-bezier(.45,0,.2,1) var(--d) both}
.xg-idle{animation:xg-mail-idle 10.5s cubic-bezier(.45,0,.2,1) var(--d) infinite}
@keyframes xg-mail{0%{opacity:0;transform:translate(var(--x),var(--y)) rotate(var(--r))}22%{opacity:.8}65%{opacity:.7}100%{opacity:0;transform:translate(0,0) rotate(0deg) scale(.2)}}
@keyframes xg-mail-idle{0%{opacity:0;transform:translate(var(--x),var(--y)) rotate(var(--r))}6%{opacity:.5}18%{opacity:.45}28%,100%{opacity:0;transform:translate(0,0) rotate(0deg) scale(.2)}}
@media (prefers-reduced-motion:reduce){.xg-mail{display:none}}
@media (max-width:420px){.xg-mail{scale:.8}}
.xg-pres{margin:-14px 0 -6px}
@media (max-height:800px){.xg-pres{transform:scale(.86);margin:-30px 0 -22px}}
@media (max-height:680px){.xg-pres{transform:scale(.7);margin:-50px 0 -42px}}
`;   // the Orbit's canvas has air around it; on a short screen it shrinks a little so the button stays in view
/** Runs while the page is still being read, before the screen is drawn: a browser that has seen the entrance skips it. */
const SEEN_SCRIPT = `try{if(!/[?&]hello\\b/.test(location.search)&&localStorage.getItem("${SEEN_KEY}"))document.documentElement.dataset.xg="done"}catch(e){}`;   // ?hello plays it again

/** Stage 1: not signed in — Continue with Google (places and invitations are decided server-side; `open` only chooses the wording). */
export function AccessGate({ notice, open = false }: { notice?: "denied" | "error" | "full"; open?: boolean }) {
  const tx = useT().t.access.gate;
  const intro = !notice;   // someone sent back from Google with a notice reads it at once
  useEffect(() => {
    if (!intro) return;
    // Remember that this browser has seen it; a tap or a key finishes it at once.
    const finish = () => { document.documentElement.dataset.xg = "done"; };
    const remember = setTimeout(() => { try { localStorage.setItem(SEEN_KEY, "1"); } catch { /* private window: it simply plays again */ } }, 3600);
    window.addEventListener("pointerdown", finish, { once: true });
    window.addEventListener("keydown", finish, { once: true });
    return () => { clearTimeout(remember); window.removeEventListener("pointerdown", finish); window.removeEventListener("keydown", finish); };
  }, [intro]);
  const at = (d: number, s: React.CSSProperties = {}) => ({ ...s, "--d": `${d}s` }) as React.CSSProperties;
  return (
    <main style={page} className={intro ? "xg" : "xg xg-still"}>
      <style dangerouslySetInnerHTML={{ __html: GLOW_CSS + (intro ? ENTRANCE_CSS : ".xg-hello{display:none}") }} />
      {intro ? <script dangerouslySetInnerHTML={{ __html: SEEN_SCRIPT }} /> : null}
      <Brand />
      <div style={center}>
        <div style={gateBox}>
          <div className={intro ? "xg-orb" : undefined}><Presence burst={intro} /></div>
          <div className="xg-stack">
            <p aria-hidden="true" className="xg-hello" style={{ ...gateHeading, fontWeight: 620 }}>
              {[...tx.greeting].map((ch, i) => <i key={i} style={{ "--i": i } as React.CSSProperties}>{ch}</i>)}<b />
            </p>
            <h1 style={at(2.1, gateHeading)} className={intro ? "xg-in" : undefined}>Xaviour</h1>
          </div>
          <p style={gateTagline} className={intro ? "xg-wipe" : undefined}>{tx.tagline}</p>
          <p style={at(2.6, { ...sub, fontSize: "0.98rem", margin: "1.5rem 0 1.1rem" })} className={intro ? "xg-in" : undefined}>{tx.signIn}</p>
          <a href="/api/auth/signin/start" style={at(2.72, gateButton)} className={intro ? "xg-in" : undefined}>{tx.continueWithGoogle}</a>
          <div style={at(2.85)} className={intro ? "xg-in" : undefined}>
            {notice === "full" ? (
              <p style={{ ...sub, marginTop: "1.4rem" }}>{open ? tx.fullOpen : tx.full}</p>
            ) : notice === "denied" ? (
              <p style={{ ...sub, marginTop: "1rem" }}>{tx.denied}</p>
            ) : notice === "error" ? (
              <p style={{ ...sub, marginTop: "1rem" }}>{tx.error}</p>
            ) : (
              <p style={{ ...quiet, fontSize: "0.86rem", marginTop: "1.4rem" }}>{open ? tx.open : tx.limited}</p>
            )}
            {open ? null : <p style={{ ...quiet, marginTop: "0.4rem" }}><a href="https://xaviour.ai/#access" style={{ color: "inherit" }}>{tx.request}</a></p>}
            <div style={{ marginTop: "0.9rem" }}><Footer googleData /></div>
          </div>
        </div>
      </div>
    </main>
  );
}

/**
 * Stage 2: invited and signed in, but no connected Google account yet — the
 * transparent disclosure of what connecting Gmail & Calendar means. Plain
 * language only; every claim here is backed by the implementation.
 */
export function ConnectOnboarding({ notice, mode = "connect" }: { notice?: "error"; mode?: "connect" | "reconnect" }) {
  const reconnect = mode === "reconnect";
  const { t } = useT();
  const tx = t.access.connect;
  // Compact layout: this stage must fit a laptop viewport (~700px tall) with
  // the CTA visible without scrolling — the three disclosure lists sit side by
  // side and wrap on narrow screens; every claim is unchanged.
  const connectBox: React.CSSProperties = { width: "100%", maxWidth: "58rem", textAlign: "center" };
  const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(15rem, 1fr))", gap: "0.7rem", marginTop: "1rem", textAlign: "left" };
  const compactCard: React.CSSProperties = { ...card, marginTop: 0, padding: "0.85rem 1rem" };
  const compactLi: React.CSSProperties = { ...li, fontSize: "0.8rem", lineHeight: 1.55 };
  return (
    <main style={page}>
      <Brand />
      <div style={{ ...center, padding: "0 1.25rem 1.5rem" }}>
        <div style={connectBox}>
          <div style={{ display: "grid", placeItems: "center" }}>
            <Orbit size={104} height={88} radiusScale={0.22} centerScale={0.6} particles={30} />
          </div>
          <h1 style={{ ...heading, fontSize: "1.6rem", margin: "0.1rem 0 0.2rem" }}>{reconnect ? tx.titleReconnect : tx.titleConnect}</h1>
          <p style={{ ...sub, margin: "0 auto", maxWidth: "36rem", fontSize: "0.86rem" }}>
            {reconnect ? tx.introReconnect : tx.introConnect}
          </p>

          <div style={grid}>
            <div style={compactCard}>
              <p style={cardTitle}>{tx.canUseTitle}</p>
              <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>
                {tx.canUse.map((item) => <li key={item} style={compactLi}>{item}</li>)}
              </ul>
            </div>
            <div style={compactCard}>
              <p style={cardTitle}>{tx.handledTitle}</p>
              <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>
                {tx.handled.map((item) => <li key={item} style={compactLi}>{item}</li>)}
              </ul>
            </div>
            <div style={compactCard}>
              <p style={cardTitle}>{tx.controlsTitle}</p>
              <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>
                {tx.controls.map((item) => <li key={item} style={compactLi}>{item}</li>)}
              </ul>
            </div>
          </div>

          <div style={{ margin: "1rem auto 0", maxWidth: "26rem" }}>
            <a href="/api/auth/google/start" style={primary}>{reconnect ? tx.titleReconnect : tx.titleConnect}</a>
          </div>
          {notice === "error" ? (
            <p style={{ ...sub, marginTop: "0.6rem" }}>{tx.error}</p>
          ) : null}
          <p style={{ ...quiet, marginTop: "0.7rem", maxWidth: "40rem", marginLeft: "auto", marginRight: "auto" }}>
            {tx.limitedUse}
          </p>
          <div style={{ ...quiet, marginTop: "0.35rem" }}>
            <a href="https://xaviour.ai/google-data" style={footLink}>{tx.howGoogleData}</a>
            {" · "}
            <a href="https://xaviour.ai/privacy" style={footLink}>{t.access.footer.privacy}</a>
            {" · "}
            <a href="https://xaviour.ai/terms" style={footLink}>{t.access.footer.terms}</a>
            {" · "}
            <form method="POST" action="/api/auth/logout" style={{ display: "inline" }}>
              <button type="submit" style={{ background: "none", border: "none", color: MUTED, fontSize: "0.8rem", cursor: "pointer", padding: 0 }}>{tx.signOut}</button>
            </form>
          </div>
        </div>
      </div>
    </main>
  );
}
