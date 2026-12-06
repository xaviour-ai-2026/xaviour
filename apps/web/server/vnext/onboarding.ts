/**
 * Beta onboarding pages (behind XAVIOUR_BETA_ONBOARDING): Welcome + Connect, Reconnect, Join (connected, not yet
 * enrolled) and Full. Server-rendered, no script (served under the enrol page's strict CSP: inline styles only,
 * forms to self). The connect copy is imported from lib/i18n/en/access.ts — the Google-verification wording, one
 * source — so nothing here can drift from what the implementation does. Design: the approved xaviour-landing-dock
 * welcome/connect screens (warm paper, the orb, ink primary actions).
 */
import { access } from "../../lib/i18n/en/access";

export type OnboardingState =
  | { kind: "connect" | "reconnect"; error?: boolean }
  | { kind: "join"; seatsLeft: number; cap: number }
  | { kind: "full"; cap: number; connected?: boolean };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const list = (items: readonly string[]) => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
const signOut = `<form method="post" action="/api/auth/logout"><button class="quiet" type="submit">${esc(access.connect.signOut)}</button></form>`;
const WAITLIST = "https://xaviour.ai/#access";

function body(state: OnboardingState): string {
  const c = access.connect;
  if (state.kind === "full") {
    return `<section class="panel"><span class="orb" aria-hidden="true"></span><h1>Early access is full.</h1>
      <p class="lede">All ${esc(String(state.cap))} free places in this round are taken. Your sign-in stays valid — join the list and we'll email you when a place opens.</p>
      <a class="primary" href="${WAITLIST}">Join the list</a>${state.connected ? `<p class="fine"><a href="/classic">Back to Xaviour</a></p>` : ""}${signOut}</section>`;
  }
  if (state.kind === "join") {
    return `<section class="panel"><span class="orb" aria-hidden="true"></span><h1>Welcome to Xaviour.</h1>
      <p class="lede">Your Gmail is connected. Join the early-access beta and Xaviour reads your last 14 days, then opens Today.</p>
      <p class="seats"><b>${esc(String(state.seatsLeft))} of ${esc(String(state.cap))}</b> free places left</p>
      <form method="post" action="/api/vnext/enroll"><button class="primary" type="submit">Continue</button></form>
      <p class="fine">Nothing is sent, archived or scheduled without your confirmation. You can disconnect at any time.</p>${signOut}</section>`;
  }
  const reconnect = state.kind === "reconnect";
  const welcome = reconnect ? "" : `<div class="welcome"><span class="orb" aria-hidden="true"></span><h1>Welcome to Xaviour.</h1>
      <p class="lede">Your place is ready. Here's what happens next — it takes a couple of minutes.</p>
      <ol class="steps"><li><b>1</b><span><strong>Connect Gmail &amp; Calendar</strong>On Google's own consent screen.</span></li>
      <li><b>2</b><span><strong>Xaviour reads the last 14 days</strong>Nothing is shown until it is real.</span></li>
      <li><b>3</b><span><strong>Today opens</strong>The few things that need you, with what Xaviour checked.</span></li></ol></div>`;
  return `${welcome}<section class="card" aria-labelledby="c-title">
      <${reconnect ? "h1" : "h2"} id="c-title">${esc(reconnect ? c.titleReconnect : c.titleConnect)}</${reconnect ? "h1" : "h2"}>
      <p class="lede">${esc(reconnect ? c.introReconnect : c.introConnect)}</p>
      ${state.error ? `<p class="notice" role="alert">${esc(c.error)}</p>` : ""}
      <div class="grid"><div class="wide"><h3>${esc(c.canUseTitle)}</h3>${list(c.canUse)}</div>
        <div><h3>${esc(c.handledTitle)}</h3>${list(c.handled)}</div><div><h3>${esc(c.controlsTitle)}</h3>${list(c.controls)}</div></div>
      <p class="limited">${esc(c.limitedUse)} <a href="https://xaviour.ai/google-data">${esc(c.howGoogleData)}</a></p>
      <div class="actions"><a class="primary" href="/api/auth/google/start">Continue to Google</a>${signOut}</div></section>`;
}

const STYLE = `:root{--warm:#f4f2ef;--paper:#fff;--ink:#0e1014;--ink-2:#30343b;--muted:#6a6f78;--line:rgba(14,16,20,.075);--line-2:rgba(14,16,20,.125);--red:#ca4c4c;
--font:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",Inter,"Segoe UI",sans-serif}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:var(--warm);color:var(--ink);font:17px/1.55 var(--font);-webkit-font-smoothing:antialiased;display:grid;place-items:center;padding:72px 20px 56px}
main{width:min(720px,100%);display:grid;gap:28px}.top{position:fixed;top:18px;left:clamp(16px,4vw,32px);font:650 18px var(--font);letter-spacing:-.02em}
h1{font-size:clamp(38px,6vw,60px);letter-spacing:-.045em;line-height:1;margin:0}.card h1,h2{font-size:clamp(26px,3.6vw,36px);letter-spacing:-.035em;margin:0}
h3{font-size:12px;letter-spacing:.08em;color:var(--muted);font-weight:700;margin:0}.lede{color:var(--ink-2);margin:0;max-width:54ch}
.welcome,.panel{display:grid;gap:16px;justify-items:center;text-align:center}.panel .lede{margin:0 auto}
.orb{width:112px;height:112px;border-radius:50%;background:radial-gradient(circle at 34% 30%,#c9d4ff,#5b7cff 38%,#2a2f5a 66%,#0b0c18 84%);box-shadow:0 0 0 14px rgba(91,124,255,.08),0 0 0 30px rgba(155,107,255,.05),0 30px 60px -20px rgba(23,26,46,.5);animation:breathe 6s ease-in-out infinite alternate}
@keyframes breathe{to{transform:scale(1.04);box-shadow:0 0 0 18px rgba(91,124,255,.1),0 0 0 36px rgba(155,107,255,.06),0 30px 60px -20px rgba(23,26,46,.5)}}
@media (prefers-reduced-motion:reduce){.orb{animation:none}}
.steps{list-style:none;padding:0;margin:4px 0 0;display:grid;gap:10px;width:100%;text-align:left}.steps li{display:flex;gap:14px;padding:16px 18px;border-radius:18px;background:var(--paper);border:1px solid var(--line)}
.steps b{flex:none;width:28px;height:28px;border-radius:50%;display:grid;place-items:center;background:var(--ink);color:#fff;font-size:13px}.steps span{font-size:14.5px;color:var(--muted)}.steps strong{display:block;font-size:16px;color:var(--ink)}
.card{padding:clamp(22px,3.4vw,36px);border-radius:28px;background:var(--paper);border:1px solid var(--line);box-shadow:0 35px 95px rgba(25,29,35,.12),0 5px 16px rgba(25,29,35,.055);display:grid;gap:18px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px 28px}.grid .wide{grid-column:1/-1}ul{margin:6px 0 0;padding-left:20px;display:grid;gap:6px;font-size:15px;color:var(--ink-2)}
.limited{font-size:13px;color:var(--muted);padding-top:14px;border-top:1px solid var(--line);margin:0}.notice{margin:0;padding:12px 14px;border-radius:14px;background:rgba(202,76,76,.06);border:1px solid rgba(202,76,76,.25)}
.actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.primary{display:inline-flex;align-items:center;justify-content:center;height:52px;padding:0 24px;border-radius:999px;border:0;background:var(--ink);color:#fff;font:600 16px var(--font);text-decoration:none;cursor:pointer}
.primary:focus-visible,.quiet:focus-visible,a:focus-visible{outline:2px solid #1265f2;outline-offset:3px}.quiet{background:none;border:0;color:var(--ink-2);font:15px var(--font);text-decoration:underline;text-underline-offset:3px;cursor:pointer;padding:8px}
form{margin:0}.seats{margin:0;color:var(--ink-2)}.fine{font-size:13.5px;color:var(--muted);margin:0;max-width:46ch}a{color:inherit}
@media (max-width:640px){.grid{grid-template-columns:minmax(0,1fr)}body{font-size:16px}}`;

export function onboardingPageHtml(state: OnboardingState): string {
  const title = state.kind === "full" ? "Early access is full" : state.kind === "reconnect" ? access.connect.titleReconnect : "Welcome";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Xaviour</title><style>${STYLE}</style></head>`
    + `<body><span class="top" aria-hidden="true">Xaviour</span><main>${body(state)}</main></body></html>`;
}
