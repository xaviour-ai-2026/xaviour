/**
 * Dock & Focus (/dock): the page gate (same rule as /v4: vNext access AND an exact pair on XAVIOUR_VNEXT_V4_USERS), the
 * "Tell Xaviour what to change" route (POST /api/vnext/situations/:id/revise: a prepared reply only, review only, never
 * stored or sent), the revision safety rules (vnext/src/api/revise.ts) and the page's pure category/preference logic
 * (vnext/web/dock/dock-logic.js), how a situation is told (vnext/web/dock/dock-brief.js) and the readable original
 * (server/google/readable.ts). Run: node --import ./scripts/register-ts.mjs --test server/vnext/dock.test.ts
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildDemo, DEMO_NOW, DEMO_SESSION } from "../../../../vnext/src/api/demo.ts";
import { parseReviseOutput, pseudonymize, reviseRequestOf, signOffName } from "../../../../vnext/src/api/revise.ts";
import { projectCanvas } from "../../../../vnext/src/clientProjection.ts";
import { injectKekForTests } from "../crypto";
import { addressList, htmlToText, readableBody, readableHtml } from "../google/readable";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie, resolveUser } from "../identity";
import { engineSendPort } from "./engineSendPort";
import { handleVnextApi, type VnextDeps } from "./http";
import { handleVnextPage } from "./httpPages";
import { DOCK_ASSETS, handleDockAsset, handleDockPage, handleV4Asset, handleV4Page } from "./v4";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "../../../../vnext/web");
const APP = "http://localhost:3000";
const T = "dev-tenant-1";
const BOTH = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-a,${T}:dev-user-b` };
const DOCK_B = { ...BOTH, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` };
let cookieA = "", cookieB = "";
before(async () => { injectKekForTests(randomBytes(32)); cookieA = await mintDevSessionCookie("a"); cookieB = await mintDevSessionCookie("b"); });
const cookie = (who: "a" | "b" | null): Record<string, string> => (who ? { cookie: `${DEV_SESSION_COOKIE}=${who === "a" ? cookieA : cookieB}` } : {});
const get = (url: string, who: "a" | "b" | null) => new Request(APP + url, { headers: cookie(who) });
const post = (url: string, who: "a" | "b" | null, body: unknown) => new Request(APP + url, { method: "POST", headers: { ...cookie(who), "content-type": "application/json", origin: APP }, body: JSON.stringify(body) });

/** Deps for the API over the synthetic demo system (it holds a prepared reply), loaded for whoever asks. */
function deps(env: Record<string, string>, revise?: VnextDeps["revise"]): VnextDeps {
  const sys = buildDemo(DEMO_NOW);
  const fail = () => { throw new Error("not used here"); };
  return { env, apiUser: resolveUser, pageUser: (r: Request) => getSessionProvider().fromCookieHeader(r.headers.get("cookie")),
    load: async () => ({ sys, session: DEMO_SESSION }), sendPort: (u: Parameters<typeof engineSendPort>[0]) => engineSendPort(u, null), journal: fail, prepare: async () => "skipped" as const,
    recovery: fail, sync: fail, now: () => Date.parse(DEMO_NOW), webDir: WEB, revise } as unknown as VnextDeps;
}
const cardsOf = () => projectCanvas(buildDemo(DEMO_NOW), DEMO_SESSION).situations;

describe("/dock gate (the same rule as /v4)", () => {
  it("is 404 when vNext is off or the V4 list is empty", async () => {
    for (const env of [{ XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` }, BOTH]) {
      assert.equal((await handleDockPage(get("/dock", "b"), deps(env))).status, 404);
      assert.equal((await handleDockAsset(get("/dock/assets/dock.js", "b"), "dock.js", deps(env))).status, 404);
    }
  });
  it("serves only a vNext user with a V4 pair; signed out is a 303 to /", async () => {
    assert.equal((await handleDockPage(get("/dock", "a"), deps(DOCK_B))).status, 404, "vNext user without a pair");
    const out = await handleDockPage(get("/dock", null), deps(DOCK_B));
    assert.equal(out.status, 303); assert.equal(out.headers.get("location"), "/");
    const ok = await handleDockPage(get("/dock", "b"), deps(DOCK_B));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "private, no-store");
    assert.match(ok.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    const html = await ok.text();
    assert.match(html, /data-session="\/api\/vnext\/session"/);
    // The Brief page's own files (brief*) belong to brief.html and are checked in briefPage.test.ts.
    for (const f of Object.keys(DOCK_ASSETS).filter((x) => !x.startsWith("brief"))) assert.ok(html.includes(`/dock/assets/${f}`), `asset path for ${f}`);
    assert.ok(html.includes('src="/v4/assets/v4-api.js"'), "reuses V4's API binding, not a copy");
    assert.doesNotMatch(html, /<script>|<script [^>]*>[^<]/, "no inline script (the CSP forbids it)");
  });
  it("assets: allow-listed names only", async () => {
    for (const f of Object.keys(DOCK_ASSETS)) assert.equal((await handleDockAsset(get(`/dock/assets/${f}`, "b"), f, deps(DOCK_B))).status, 200, f);
    for (const f of ["index.html", "../v4/v4.js", "v4-api.js", "app.js"]) assert.equal((await handleDockAsset(get(`/dock/assets/${f}`, "b"), f, deps(DOCK_B))).status, 404, f);
    assert.equal((await handleDockAsset(get("/dock/assets/dock.js", "a"), "dock.js", deps(DOCK_B))).status, 404, "no pair");
  });
  it("the page has no demo data, no fabricated send and no network call outside the existing APIs", () => {
    const src = Object.keys(DOCK_ASSETS).filter((f) => f.endsWith(".js")).map((f) => readFileSync(path.join(WEB, "dock", f), "utf8")).join("\n");
    assert.doesNotMatch(src, /Laura Chen|Pinewell|DEMO_FILES|demo — not sent/);
    assert.doesNotMatch(src, /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|mailto:/, "requests go only through V4API");
    assert.doesNotMatch(src, /Reply all|data-action="forward"|Bcc|Add attachment|Outlook/, "unsupported actions are not shown");
  });
});

describe("td79: XAVIOUR_DOCK_DEFAULT=on makes Dock the app for everyone with access (onboarding stays off)", () => {
  const ON = { ...DOCK_B, XAVIOUR_DOCK_DEFAULT: "on" };
  const root = (env: Record<string, string>, who: "a" | "b" | null, url = "/") => handleVnextPage(get(url, who), deps(env), { root: true });
  const ok = { body: "Hi Marta,\n\nYes.\n\nBest,\nSam", instruction: "Make it more formal" };
  it("the root sends a user with access to /dock; flag absent or not exactly 'on' → the canvas as before", async () => {
    for (const who of ["a", "b"] as const) {
      const r = await root(ON, who);
      assert.equal(r.status, 303, who); assert.equal(r.headers.get("location"), "/dock", who);
    }
    for (const env of [DOCK_B, { ...DOCK_B, XAVIOUR_DOCK_DEFAULT: "true" }]) {
      const r = await root(env, "b");
      assert.equal(r.status, 200); assert.match(await r.text(), /<html/);
    }
  });
  it("the older canvas stays a fallback at /?view=canvas for the V4 list only", async () => {
    const b = await root(ON, "b", "/?view=canvas");
    assert.equal(b.status, 200, "V4-list user keeps the canvas"); assert.match(await b.text(), /<html/);
    const a = await root(ON, "a", "/?view=canvas");
    assert.equal(a.status, 303, "anyone else is sent to Dock"); assert.equal(a.headers.get("location"), "/dock");
  });
  it("a stale cookie still clears and lands on /; access rules are unchanged (no access → not Dock)", async () => {
    const out = await root(ON, null);
    assert.equal(out.status, 303); assert.equal(out.headers.get("location"), "/");
    const noAccess = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-b`, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b`, XAVIOUR_DOCK_DEFAULT: "on" };
    assert.notEqual((await root(noAccess, "a")).headers.get("location"), "/dock", "a has no vNext access");
    const page = await handleDockPage(get("/dock", "a"), deps(noAccess));
    assert.equal(page.status, 303, "no access → / (enrol page or classic), never Dock"); assert.equal(page.headers.get("location"), "/");
  });
  it("Dock page, its assets, V4's API binding and revise open to a user with access but no V4 pair; /v4 itself does not", async () => {
    assert.equal((await handleDockPage(get("/dock", "a"), deps(DOCK_B))).status, 404, "flag off: as before");
    assert.equal((await handleDockPage(get("/dock", "a"), deps(ON))).status, 200);
    for (const f of Object.keys(DOCK_ASSETS)) assert.equal((await handleDockAsset(get(`/dock/assets/${f}`, "a"), f, deps(ON))).status, 200, f);
    assert.equal((await handleV4Asset(get("/v4/assets/v4-api.js", "a"), "v4-api.js", deps(ON))).status, 200, "Dock's API binding");
    assert.equal((await handleV4Asset(get("/v4/assets/v4.js", "a"), "v4.js", deps(ON))).status, 404, "the rest of V4 stays V4-list only");
    assert.equal((await handleV4Page(get("/v4", "a"), deps(ON))).status, 404, "/v4 stays V4-list only");
    const id = cardsOf().find((c) => c.preparedAction)!.situationId;
    const stub = async () => ({ ok: true as const, body: "Dear Marta" });
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "a", ok), deps(DOCK_B, stub))).status, 404, "flag off: as before");
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "a", ok), deps(ON, stub))).status, 200);
  });
});

describe("POST /api/vnext/situations/:id/revise", () => {
  const prepared = () => cardsOf().find((c) => c.preparedAction)!;
  const plain = () => cardsOf().find((c) => !c.preparedAction)!;
  const ok = { body: "Hi Marta,\n\nYes, your data stays in the EU.\n\nBest,\nSam", instruction: "Make it more formal" };
  it("needs a session, vNext access AND the Dock/V4 list (as if absent otherwise)", async () => {
    const id = prepared().situationId, stub = async () => ({ ok: true as const, body: "Dear Marta" });
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, null, ok), deps(DOCK_B, stub))).status, 401);
    const onlyA = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-a`, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` };
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "b", ok), deps(onlyA, stub))).status, 404, "on the list without vNext access");
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "a", ok), deps(DOCK_B, stub))).status, 404, "vNext user not on the list");
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "b", ok), deps(BOTH, stub))).status, 404, "no list at all");
  });
  it("is bounded, only for a card with a prepared reply, and returns the revision for review", async () => {
    const seen: unknown[] = [];
    const d = deps(DOCK_B, async (_u, r, recipient) => { seen.push({ r, recipient }); return { ok: true as const, body: "Dear Marta,\n\nYes, your data stays in the EU.\n\nKind regards,\nSam" }; });
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${prepared().situationId}/revise`, "b", { body: "", instruction: "x" }), d)).status, 400);
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${prepared().situationId}/revise`, "b", { body: "x", instruction: "y".repeat(401) }), d)).status, 400);
    assert.equal((await handleVnextApi(post("/api/vnext/situations/sit-999/revise", "b", ok), d)).status, 404);
    const notOffered = await handleVnextApi(post(`/api/vnext/situations/${plain().situationId}/revise`, "b", ok), d);
    assert.equal(notOffered.status, 409);
    assert.deepEqual((await notOffered.json()).reasons, ["NOT_OFFERED"]);
    const r = await handleVnextApi(post(`/api/vnext/situations/${prepared().situationId}/revise`, "b", ok), d);
    assert.equal(r.status, 200);
    assert.match((await r.json()).body, /^Dear Marta/);
    assert.equal(seen.length, 1, "the model is asked only for the valid request");
    assert.equal((seen[0] as { recipient: string }).recipient, prepared().party.display, "the recipient's name comes from the server's card");
  });
  it("says plainly when the model is unavailable or over budget", async () => {
    const id = prepared().situationId;
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "b", ok), deps(DOCK_B, async () => ({ ok: false as const, error: "no_model" as const })))).status, 503);
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "b", ok), deps(DOCK_B, async () => ({ ok: false as const, error: "budget" as const })))).status, 429);
    assert.equal((await handleVnextApi(post(`/api/vnext/situations/${id}/revise`, "b", ok), deps(DOCK_B, async () => ({ ok: false as const, error: "unsafe_output" as const })))).status, 502);
  });
});

describe("revision safety (vnext/src/api/revise.ts)", () => {
  const before = "Hi RECIPIENT,\n\nThe renewal is 2 years at the same rate.\n\nBest,\nSENDER";
  it("accepts a plain revision that keeps the facts", () => {
    assert.equal(parseReviseOutput('{"body":"Dear RECIPIENT,\\n\\nThe renewal is 2 years at the same rate.\\n\\nKind regards,\\nSENDER"}', before)?.startsWith("Dear"), true);
  });
  it("refuses links, addresses, markup, placeholders, tokens, new numbers and no change", () => {
    for (const body of ["See https://x.example", "Write to a@b.example", "Pay at pay-now.example.com today", "<b>Hi</b>", "Hi [NAME]", "Hi PERSON_3",
      "The renewal is 3 years at the same rate.", "The renewal is two years, five hundred euro.", "The renewal is 2 years, signed Friday.", "Call 0851234567", before])
      assert.equal(parseReviseOutput(JSON.stringify({ body }), before), null, body);
    assert.equal(parseReviseOutput("not json", before), null);
  });
  it("only the full name and a given first name are masked; ordinary words never are", () => {
    const p = pseudonymize("Hi Mary,\n\nThe cost of the repair is in the Bank of Ireland letter.\n\nBest,\nSam", { recipient: "Mary of Bank of Ireland", self: "Sam" });
    assert.equal(p.text, "Hi RECIPIENT,\n\nThe cost of the repair is in the Bank of Ireland letter.\n\nBest,\nSENDER");
    assert.equal(p.restore("Dear RECIPIENT,\n\nKind regards,\nSENDER"), "Dear Mary,\n\nKind regards,\nSam");
    const noSelf = pseudonymize("Hi Mary,\n\nYes.\n\nTalk soon", { recipient: "Mary Byrne", self: signOffName("Hi Mary,\n\nYes.\n\nTalk soon") });
    assert.equal(noSelf.text, "Hi RECIPIENT,\n\nYes.\n\nTalk soon", "no sign-off name → no SENDER role at all");
    assert.equal(parseReviseOutput('{"body":"Dear RECIPIENT,\\n\\nYes.\\n\\nBest,\\nSENDER"}', noSelf.text), null, "a role the draft never had is refused");
    for (const closing of ["Talk soon", "Thanks!", "Best regards", "cheers"]) assert.equal(signOffName(`Hi,\n\n${closing}`), undefined, closing);
  });
  it("names become roles before the model and come back after", () => {
    const p = pseudonymize("Hi Marta,\n\nThanks Marta Vidal.\n\nBest,\nSam", { recipient: "Marta Vidal", self: "Sam" });
    assert.equal(p.text, "Hi RECIPIENT,\n\nThanks RECIPIENT.\n\nBest,\nSENDER");
    assert.equal(p.restore("Dear RECIPIENT,\n\nKind regards,\nSENDER"), "Dear Marta,\n\nKind regards,\nSam");
    assert.equal(signOffName("Hi,\n\nYes.\n\nBest,\nSam Patel"), "Sam Patel");
    assert.equal(signOffName("Hi,\n\nSee you on 5 May."), undefined);
  });
  it("bounds the request", () => {
    assert.equal(reviseRequestOf({ body: "x", instruction: "shorter" })?.instruction, "shorter");
    for (const bad of [null, [], { body: "x" }, { instruction: "y" }, { body: "x".repeat(2001), instruction: "y" }]) assert.equal(reviseRequestOf(bad), null);
  });
});

describe("Dock categories and preferences (vnext/web/dock/dock-logic.js)", () => {
  // vnext/ is an ES module package, so the classic script registers its global instead of exporting.
  const mod = createRequire(import.meta.url)(path.join(WEB, "dock", "dock-logic.js"));
  const L = mod.normalize ? mod : (globalThis as unknown as { DockLogic: typeof mod }).DockLogic;
  it("Today is NOW then DECIDE (nothing that asks something of you leaves Today); Catch up is WORTH_KNOWING; Waiting as placed; Handled is never a card", () => {
    const cards = cardsOf();
    const today = L.cardsFor(cards, "today");
    assert.ok(today.every((c: { candidateSection: string }) => ["NOW", "DECIDE"].includes(c.candidateSection)));
    const firstDecide = today.findIndex((c: { candidateSection: string }) => c.candidateSection === "DECIDE");
    assert.ok(firstDecide < 0 || today.slice(firstDecide).every((c: { candidateSection: string }) => c.candidateSection === "DECIDE"));
    assert.equal(today.length, L.countOf(cards, "NOW") + L.countOf(cards, "DECIDE"), "today");
    for (const [cat, sec] of [["catchup", "WORTH_KNOWING"], ["waiting", "WAITING"]]) assert.equal(L.cardsFor(cards, cat).length, L.countOf(cards, sec), cat);
    const shown = ["today", "catchup", "waiting"].reduce((n, c) => n + L.cardsFor(cards, c).length, 0);
    assert.equal(shown + L.countOf(cards, "HANDLED"), cards.length, "every card is in exactly one place");
  });
  it("People: every open card about a person, grouped by that person; organisations and Handled never", () => {
    const cards = cardsOf(), people = L.cardsFor(cards, "people");
    assert.ok(people.length > 0);
    assert.ok(people.every((c: { party: { kind: string }; candidateSection: string }) => c.party.kind === "person" && c.candidateSection !== "HANDLED"));
    const keys = people.map((c: { party: { ref?: string; display: string } }) => c.party.ref || c.party.display);
    assert.ok(keys.every((k: string, i: number) => i === 0 || k === keys[i - 1] || !keys.slice(0, i).includes(k)), "one person's cards sit together");
  });
  it("preferences: defaults, corrupted storage, order (the old Decide and Review slots are Catch up), and the dock keeps one category", () => {
    const ALL = ["today", "catchup", "waiting", "people", "tidy"];
    assert.deepEqual(L.normalize(null).dock.order, ALL);
    assert.deepEqual(L.load({ getItem: () => "{broken" }).dock.order, ALL);
    assert.deepEqual(L.normalize({ dock: { order: ["tidy", "decide", "today"] } }).dock.order, ["tidy", "catchup", "today", "waiting", "people"]);
    assert.deepEqual(L.normalize({ dock: { order: ["review", "today", "review"] } }).dock.order, ["catchup", "today", "waiting", "people", "tidy"]);
    assert.deepEqual(L.normalize({ dock: { order: ALL, hidden: ["decide"] } }).dock.hidden, ["catchup"]);
    let dock = L.normalize(null).dock;
    for (const id of ["today", "catchup", "waiting", "people"]) dock = L.toggleHidden(dock, id);
    assert.equal(L.toggleHidden(dock, "tidy").refused, true);
    assert.equal(L.catForKey(L.normalize(null).dock, "2"), "catchup");
  });
  it("the name for the greeting: typed by the user, cleaned, bounded; absent by default (never derived from an address)", () => {
    assert.equal(L.normalize(null).view.name, "");
    assert.equal(L.set(L.normalize(null), "view.name", "  Alexander  ").view.name, "Alexander");
    assert.equal(L.set(L.normalize(null), "view.name", "Ana-María O’Neil").view.name, "Ana-María O’Neil");
    assert.doesNotMatch(L.set(L.normalize(null), "view.name", '<img src=x onerror=1>"x@y.com').view.name, /[<>="@.0-9]/);
    assert.equal(L.set(L.normalize(null), "view.name", "x".repeat(80)).view.name.length, 30);
    assert.equal(L.normalize({ view: { name: 42 } }).view.name, "");
  });
});

describe("the original, readable (server/google/readable.ts)", () => {
  const b64 = (t: string) => Buffer.from(t).toString("base64url");
  it("HTML: no comments, head, style, script or hidden preheader; paragraphs, lists, links and entities kept", () => {
    const t = htmlToText(`<html><head><title>T</title><style>p{color:red}</style></head><body><!--[if mso]><table><![endif]-->
      <div style="display:none;max-height:0">Preheader &zwnj;&zwnj;</div><p>Hi Ana,</p><p>The Miller&#39;s Valley   hike is on <b>31 Oct</b>.<br>Meet at 9:30.</p>
      <ul><li>Boots</li><li>Water</li></ul><p><a href="https://millrace.example/r?a=1&amp;b=2">See the route</a>, <a href="mailto:x@y.ie">mail us</a><a href="https://t.co/x"><img src="l.png"></a></p>
      <table><tr><td>Total</td><td>&euro;20</td></tr></table><script>alert(1)</script></body></html>`);
    assert.equal(t, "Hi Ana,\n\nThe Miller's Valley hike is on 31 Oct.\nMeet at 9:30.\n\n• Boots\n• Water\n\nSee the route <https://millrace.example/r?a=1&b=2>, mail us\n\nTotal €20");
    for (const bad of ["<!--", "<script", "alert", "Preheader", "&#", "<b>", "mso"]) assert.ok(!t.includes(bad), bad);
  });
  it("prefers the sender's real plain text; a 'plain' part carrying markup falls back to the HTML part", () => {
    const plain = { mimeType: "text/plain", body: { data: b64("Hello Ana,\r\n\r\n\r\n\r\nSee you  there.\u200c\u034f") } };
    assert.equal(readableBody({ mimeType: "multipart/alternative", parts: [plain, { mimeType: "text/html", body: { data: b64("<p>other</p>") } }] }), "Hello Ana,\n\nSee you there.");
    const fake = { mimeType: "text/plain", body: { data: b64("<!--[if !mso]><!-->\nHi<br>") } };
    assert.equal(readableBody({ mimeType: "multipart/alternative", parts: [fake, { mimeType: "text/html", body: { data: b64("<p>Hi <i>there</i></p>") } }] }), "Hi there");
    assert.equal(readableBody({ mimeType: "multipart/mixed", parts: [{ mimeType: "text/plain", filename: "notes.txt", body: { data: b64("attached") } }] }), "", "an attachment is not the body");
  });
  it("honours the part's charset, and To/Cc keep quoted names with commas together", () => {
    const latin1 = Buffer.from([0x43, 0x61, 0x66, 0xe9]).toString("base64url");
    assert.equal(readableBody({ mimeType: "text/plain", headers: [{ name: "Content-Type", value: 'text/plain; charset="iso-8859-1"' }], body: { data: latin1 } }), "Café");
    assert.deepEqual(addressList('"Keane, Alan" <Alan@x.ie>, b@y.com, Bob <bob@z.io>'), ["alan@x.ie", "b@y.com", "bob@z.io"]);
  });
});

describe("the original, readable — review cases", () => {
  it("the sender's HTML is kept for the sandboxed reader, made inert: no scripts, frames, forms, handlers or script links", () => {
    const b64 = (t: string) => Buffer.from(t).toString("base64url");
    const html = readableHtml({ mimeType: "text/html", body: { data: b64(`<style>p{color:red}</style><h1>Title</h1><p onclick="steal()">Hi <b>Ana</b></p><script>alert(1)</script><iframe src="https://x"></iframe>
      <form action="https://x"><input name=a></form><a href="javascript:alert(1)">bad</a><a href=" JaVaScRiPt:alert(2)">bad2</a><img src=x onerror=alert(3)><table><tr><td>cell</td></tr></table><!-- secret -->`) } })!;
    assert.match(html, /<h1>Title<\/h1>/); assert.match(html, /<b>Ana<\/b>/); assert.match(html, /<td>cell<\/td>/); assert.match(html, /<style>/);
    assert.doesNotMatch(html, /<script|alert\(1\)|<iframe|<form|<input|onclick|onerror|javascript:|secret/i);
    assert.equal(readableHtml({ mimeType: "text/plain", body: { data: b64("plain only") } }), null);
    assert.equal(readableHtml({ mimeType: "text/html", body: { data: b64("x".repeat(300_001)) } }), null, "too large: the text reader is used");
  });
  const b64 = (t: string) => Buffer.from(t).toString("base64url");
  it("release 101: a <meta>, <link> or <base> in the head no longer cuts the rest of the email (the blank reader)", () => {
    const html = readableHtml({ mimeType: "text/html", body: { data: b64(`<html>\r\n<head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8">\r\n<link rel="stylesheet" href="https://x/s.css"><base href="https://x/">\r\n<style>p{margin:0}</style></head>\r\n<body><p>Your grant application has been received.</p><embed src="https://x/e"></body></html>`) } })!;
    assert.match(html, /Your grant application has been received\./);
    assert.doesNotMatch(html, /<meta|<link|<base|<embed/i);
    assert.match(html, /<style>/, "formatting stays");
    // Review of 101: quoted "<" or ">", a tag rebuilt by removing an inner one, and an unclosed one never survive.
    for (const evil of ['<meta http-equiv="refresh" content="0;url=https://e.example/#<">', "<me<meta>ta http-equiv=refresh content=\"0;url=https://e.example/\">", '<base href="https://e/<x">', '<link rel=dns-prefetch href="//t.example/<">', "<meta name=referrer content=unsafe-url", "<META\nname=referrer content='a>b'>"]) {
      const out = readableHtml({ mimeType: "text/html", body: { data: b64(`<p>Hello there, this is the body.</p>${evil}<p>after</p>`) } })!;
      assert.doesNotMatch(out, /<\s*(meta|base|link)\b/i, evil); assert.match(out, /Hello there/);
    }
    const t0 = performance.now(); readableHtml({ mimeType: "text/html", body: { data: b64('<meta a="'.repeat(30_000)) } });
    assert.ok(performance.now() - t0 < 1500, "hostile unclosed quotes stay fast");
  });
  it("hostile HTML stays fast: unclosed comments, conditionals, styles, anchors, quotes and hidden blocks", () => {
    for (const unit of ["<!--x", "<![x", "<style", "<a href=x>", '<a href="x', "<a ", "<", '<div style="display:none">', "<p", "<header"]) {
      const t0 = performance.now(); htmlToText(unit.repeat(Math.ceil(200_000 / unit.length)));
      assert.ok(performance.now() - t0 < 500, `${unit}: ${Math.round(performance.now() - t0)} ms`);
    }
  });
  it("a quoted address in a plain reply is not markup; link labels decode once; quoted styles still hide preheaders", () => {
    assert.equal(readableBody({ mimeType: "text/plain", body: { data: b64("Hi\n\nOn Mon, Pat <p.jones@x.com> wrote:\n> line1") } }), "Hi\n\nOn Mon, Pat <p.jones@x.com> wrote:\n> line1");
    assert.equal(htmlToText('<a href="https://x.com">Terms &lt;new&gt; here</a>'), "Terms <new> here <https://x.com>");
    assert.equal(readableBody({ mimeType: "text/plain", body: { data: b64("Payment of &euro;45.03 on 30/10") } }), "Payment of €45.03 on 30/10");
    assert.equal(htmlToText(`<span style="font-family:'Arial';display:none">preheader</span><header>Top</header><p>Body</p>`), "Top\nBody");
  });
});

describe("how a situation is told (vnext/web/dock/dock-brief.js)", () => {
  const mod = createRequire(import.meta.url)(path.join(WEB, "dock", "dock-brief.js"));
  const Br = mod.brief ? mod : (globalThis as unknown as { DockBrief: typeof mod }).DockBrief;
  const base = { candidateSection: "NOW", party: { display: "google.com" }, title: "Action required: billing", dueAt: null, freshness: { sourceState: "current", asOf: "2026-11-01T00:00:00Z" } };
  const generic = { move: "Act on it in the sender's system, then tell Xaviour it is dealt with." };
  it("Today: a person waiting first, then classified notices, then a bare 'action required'; the server's order inside", () => {
    const cards = [{ id: 1, reasonCode: "EVIDENCE_ACTION" }, { id: 2, reasonCode: "NOTICE_ACTION" }, { id: 3, reasonCode: "OPEN_ASK" }, { id: 4, reasonCode: "NOTICE_KNOW", candidateSection: "WORTH_KNOWING" }, { id: 5, reasonCode: "OPEN_ASK", preparedAction: {} }]
      .map((c) => ({ candidateSection: "NOW", ...c }));
    assert.deepEqual(Br.prioritise(cards).map((c: { id: number }) => c.id), [5, 3, 2, 1, 4]);
  });
  it("cards tell the situation, not the subject, and do not repeat the party", () => {
    assert.equal(Br.headline({ ...base, reason: "An account is past due. It needs you to act." }), "An account is past due");
    assert.equal(Br.headline({ ...base, party: { display: "ana@x.ie" }, reason: "ana@x.ie is waiting on you. A reply is prepared for you to check." }), "Waiting on your reply");
    assert.equal(Br.headline({ ...base, title: "Booking confirmed", reason: "A consequential notice. Worth knowing; nothing to decide." }), "Booking confirmed");
    assert.match(Br.outcome({ ...base, reasonCode: "NOTICE_ACTION" }).text, /You act on google.com’s side/);
    assert.equal(Br.outcome({ ...base, reasonCode: "NOTICE_KNOW", candidateSection: "WORTH_KNOWING" }).text, "Nothing to do");
  });
  it("a notice gets a recommendation from its family, never the generic line, and who does what is split", () => {
    const b = Br.brief({ ...base, reasonCode: "NOTICE_ACTION", reason: "An account is past due. It needs you to act.", recommendation: generic },
      { open: [{ topics: ["account_past_due"] }], evidence: [] }, [{ action: "acknowledge", label: "I've dealt with it" }, { action: "defer", label: "Later" }]);
    assert.match(b.happened, /google.com wrote about a payment on your account that is due or overdue/);
    assert.match(b.recommends, /^Check your google.com billing/); assert.ok(!/sender's system/.test(b.recommends));
    assert.deepEqual(b.xaviour, ["brings this back tomorrow if you ask", "files it once you choose “I've dealt with it”"]);
    assert.match(b.you, /Xaviour can’t sign in, pay or change settings/);
    assert.ok(!/\b(paid|was sent|has been)\b/i.test(JSON.stringify(b)), "never claims an outside action happened");
  });
  it("an obligation only the message's wording claims is said to be unconfirmed, and its date is not made a deadline", () => {
    const b = Br.brief({ ...base, reasonCode: "EVIDENCE_ACTION", reason: "The message itself says you need to act.", recommendation: generic },
      { open: [{ topics: ["unclassified"] }], evidence: [{ predicate: "action_required", value: "yes", status: "CANDIDATE" }, { predicate: "deadline", value: "2026-12-04", status: "CANDIDATE" }] }, []);
    assert.match(b.unsure, /not confirmed/); assert.match(b.matters, /4 Dec \(Xaviour’s reading, not confirmed\)/); assert.ok(!/By 4 Dec/.test(b.recommends));
  });
  it("a prepared reply is told as a draft you check; a message Xaviour could not read says so", () => {
    const p = Br.brief({ ...base, reasonCode: "OPEN_ASK", party: { display: "Ana" }, reason: "Ana is waiting on you.", preparedAction: {}, recommendation: { move: "Review the reply (reply covering: timeline)" } }, { prepared: { draft: "Hi Ana" } }, []);
    assert.match(p.recommends, /^Read the draft Xaviour prepared for Ana/); assert.ok(p.xaviour.some((x: string) => /only after you confirm/.test(x)));
    assert.match(Br.brief({ ...base, reasonCode: "NOT_UNDERSTOOD", reason: "Xaviour could not read this safely." }, null, []).unsure, /won’t guess/);
  });
  it("an expired draft, an unreadable date, someone else's item and an event are told truthfully", () => {
    const expired = Br.brief({ ...base, reasonCode: "OPEN_ASK", reason: "Ana is waiting on you.", preparedAction: {} }, { prepared: { draft: null } }, []);
    assert.equal(expired.xaviour.length, 0); assert.match(expired.recommends, /can’t be used right now/); assert.ok(!/review and send/.test(expired.you));
    const odd = Br.brief({ ...base, reasonCode: "EVIDENCE_ACTION", reason: "The message itself says you need to act." }, { evidence: [{ predicate: "deadline", value: "next Friday", status: "CANDIDATE" }] }, []);
    assert.ok(!/Invalid/.test(JSON.stringify(odd)));
    const owned = Br.brief({ ...base, reasonCode: "OWNED_BY_OTHER", reason: "You said someone else owns this.", waiting: { on: "Someone else" } }, null, []);
    assert.ok(!/waiting on|reply/i.test(owned.happened + owned.xaviour.join(" ")), JSON.stringify(owned));
    assert.match(Br.brief({ ...base, reasonCode: "EVENT_UPCOMING", reason: "An event is coming up.", dueAt: "2026-11-20T18:00:00Z" }, null, []).matters, /On 20 Nov\./);
  });
  it("the kind of situation comes from its codes: request, security, money, outside action, information", () => {
    const k = (reasonCode: string, topics: string[] = [], extra = {}) => Br.kind({ ...base, reasonCode, ...extra }, { open: [{ topics }] }).key;
    assert.equal(k("OPEN_ASK"), "request"); assert.equal(k("NOTICE_ACTION", ["security_alert"]), "security"); assert.equal(k("NOTICE_ACTION", ["account_past_due"]), "money");
    assert.equal(k("EVIDENCE_ACTION", ["action_required"]), "external"); assert.equal(k("NOTICE_KNOW", [], { candidateSection: "WORTH_KNOWING" }), "info");
    const info = Br.brief({ ...base, reasonCode: "NOTICE_KNOW", candidateSection: "WORTH_KNOWING", reason: "Worth knowing." }, { open: [] }, [{ action: "defer" }]);
    assert.equal(info.recommends, "Nothing needed from you.");
  });
  it("the hike: a draft Guardian finds unsupported is not the lead, its claim is quoted, and the request is told as unconfirmed", () => {
    const c = { ...base, reasonCode: "OPEN_ASK", party: { display: "harbourrow@millrace.example" }, relationshipLabel: "Not known to Xaviour", title: "Trailfolk x Millrace Community Hike", preparedAction: {},
      reason: "harbourrow@millrace.example is waiting on you. A reply is prepared for you to check." };
    const d = { open: [{ kind: "ask", party: "harbourrow@millrace.example", topics: ["timeline"] }], evidence: [],
      prepared: { draft: "Hi,\n\nThanks for your email. The Mill Valley Hike is scheduled. The Waterfall Walk distance has been noted.", guardian: { verdict: "REPLAN", codes: ["EXTERNAL_RECIPIENT", "UNSUPPORTED_CLAIM", "CONFIRMATION_REQUIRED"] } } };
    const b = Br.brief(c, d, [{ action: "defer" }], true);
    assert.equal(b.leadReply, false); assert.equal(b.kind.label, "Maybe a request · not confirmed");
    assert.deepEqual(b.check.claims, ["The Mill Valley Hike is scheduled.", "The Waterfall Walk distance has been noted."]);
    assert.match(b.recommends, /^Read the email before replying/); assert.ok(!/waiting on you|prepared for you/.test(b.matters), b.matters);
    const st = Br.story(c, d, b, () => null);
    assert.equal(st.headline, "Xaviour isn’t sure this needs a reply"); assert.match(st.next, /^Read the email before replying/);
    assert.ok(!b.xaviour.some((x: string) => /only after you confirm/.test(x)), "the flagged draft is never promised as the reply");
  });
  it("Insights read as a briefing: the situation said once, context in plain words, no repeats, one next step", () => {
    const c = { ...base, reasonCode: "OPEN_ASK", party: { display: "Marta Vidal", kind: "person" }, relationshipLabel: "Customer", title: "Data residency question", preparedAction: {}, reason: "Marta Vidal is waiting on you." };
    const d = { open: [{ kind: "ask", party: "Marta Vidal", topics: ["data_location"] }, { kind: "commitment", party: "You", topics: ["data_location"] }], evidence: [],
      timeline: [{ source: "Gmail", direction: "to_you", at: "2026-10-01T09:00:00Z" }, { source: "Gmail", direction: "from_you", at: "2026-10-02T09:00:00Z" }, { source: "Gmail", direction: "to_you", at: "2026-10-05T09:00:00Z" }],
      prepared: { draft: "Hi Marta", guardian: { verdict: "PASS", codes: [] } } };
    const st = Br.story(c, d, Br.brief(c, d, [], true), () => null);
    assert.equal(st.headline, "Marta Vidal is waiting on your answer");
    assert.match(st.paras[0], /^Marta Vidal, a customer, asked you about data location/); assert.equal((st.paras.join(" ").match(/Marta Vidal/g) || []).length, 1);
    assert.match(st.paras[1], /conversation of 3 messages; you last wrote on 2 Oct/); assert.match(st.paras[1], /Earlier you said you would follow up on data location/);
    assert.deepEqual(st.open, []); assert.equal(st.next, "Check the reply, change anything you like, then send it.");
    const info = Br.brief({ ...base, reasonCode: "NOTICE_KNOW", candidateSection: "WORTH_KNOWING", reason: "Worth knowing." }, { open: [] }, []);
    assert.equal(Br.story({ ...base, reasonCode: "NOTICE_KNOW", candidateSection: "WORTH_KNOWING" }, { open: [] }, info, () => null).next, null);
  });
  it("a proposed revision shows exactly what changed", () => {
    const w = Br.diffWords("Hi Marta, see you Friday.", "Hi Marta, does Thursday work?");
    assert.equal(w.filter((x: { op: string }) => x.op === "same").map((x: { t: string }) => x.t).join(""), "Hi Marta,   ");
    assert.ok(w.some((x: { op: string; t: string }) => x.op === "add" && /Thursday/.test(x.t)) && w.some((x: { op: string; t: string }) => x.op === "del" && /Friday/.test(x.t)));
  });
  it("a clean draft from an unknown sender still leads: unknown senders can ask real things", () => {
    const c = { ...base, reasonCode: "OPEN_ASK", party: { display: "olivia@x.ie" }, relationshipLabel: "Not known to Xaviour", preparedAction: {}, reason: "olivia@x.ie is waiting on you." };
    const b = Br.brief(c, { open: [{ kind: "ask", party: "olivia@x.ie", topics: [] }], evidence: [], prepared: { draft: "Hi Olivia, here they are.", guardian: { verdict: "PASS", codes: ["CONFIRMATION_REQUIRED"] } } }, [], true);
    assert.equal(b.leadReply, true); assert.equal(b.check.ok, true); assert.match(b.recommends, /^Read the draft Xaviour prepared/);
    assert.equal(b.kind.label, "A request for you"); assert.ok(!b.open.some((x: string) => /hasn’t confirmed/.test(x)));
    const none = Br.brief({ ...c, preparedAction: null }, { open: [], evidence: [] }, []);
    assert.match(none.recommends, /reply in Gmail if it needs an answer/); assert.ok(!/Open the card/.test(none.recommends));
  });
});

// Focus consistency (2026-11-13): one state per card; title, narrative, open items and controls all follow it. Every
// shape below is one the engine emits (vnext/src/clientProjection.ts, corrections.ts) or, where noted, a defensive one.
describe("Focus tells one consistent state (vnext/web/dock/dock-brief.js)", () => {
  const mod = createRequire(import.meta.url)(path.join(WEB, "dock", "dock-brief.js"));
  const Br = mod.brief ? mod : (globalThis as unknown as { DockBrief: typeof mod }).DockBrief;
  const fresh = { dueAt: null, freshness: { sourceState: "current", asOf: "2026-11-01T00:00:00Z" } };
  const elena = { display: "Elena Ruiz", kind: "person" };
  const all = (c: object, d: object, offered: object[] = []) => { const b = Br.brief(c, d, offered); return { b, st: Br.story(c, d, b, () => null), text: JSON.stringify([b, Br.story(c, d, b, () => null), Br.headline(c), Br.outcome(c), Br.kind(c, d)]) }; };
  // The card and detail the server returns after "Already handled" on a personal request: the card is CLOSED/HANDLED,
  // the detail still lists the derived ask and the user's commitments as open, and an old flagged draft may remain.
  const closed = { ...fresh, candidateSection: "HANDLED", reasonCode: "CLOSED", engagement: "established", party: elena, relationshipLabel: "Personal", title: "Deposit for the flat", reason: "You closed this.",
    draft: { state: "none", why: null }, recommendation: { move: "Nothing is needed from you." }, primaryAction: null, relationship: { basis: "contact" },
    correctionOptions: [{ correction: "this_is_mine", label: "Bring back" }, { correction: "xaviour_got_this_wrong", label: "Xaviour got this wrong" }] };
  const openItems = [{ kind: "ask", status: "open", party: "Elena Ruiz", topics: [] }, { kind: "commitment", status: "open", party: "You", topics: [] }, { kind: "commitment", status: "open", party: "You", topics: [] }];
  it("a handled personal request reads closed everywhere: no 'Still open', no 'waiting on your answer', no next step", () => {
    const d = { open: openItems, evidence: [], prepared: { draft: "Hi Elena, the deposit has been paid.", guardian: { verdict: "REPLAN", codes: ["UNSUPPORTED_CLAIM"] } } };
    const { b, st, text } = all(closed, d);
    assert.equal(Br.state(closed), "closed"); assert.equal(b.state, "closed");
    assert.equal(st.openLabel, "What this was about"); assert.ok(st.open.some((x: string) => /Elena Ruiz asked something/.test(x)));
    assert.equal(st.headline, "You closed this"); assert.match(b.kind.label, /^Closed/); assert.equal(st.next, null);
    assert.ok(!/Still open|waiting on your|is waiting on|reply in Gmail|answer in Gmail|deposit has been paid/i.test(text), text);
    // The same card closed while Xaviour was unsure about it is still told as closed, not as "your call".
    const unsure = all({ ...closed, engagement: "uncertain", relationship: { basis: "unknown" } }, { open: openItems, evidence: [] });
    assert.match(unsure.b.kind.label, /^Closed/); assert.equal(unsure.st.headline, "You closed this"); assert.ok(!/your call|isn’t sure|Read it and tell/i.test(unsure.text), unsure.text);
    // An open card keeps the present-tense label.
    const live = { ...closed, candidateSection: "WORTH_KNOWING", reasonCode: "NOTICE_KNOW", reason: "Worth knowing." };
    assert.equal(all(live, { open: openItems, evidence: [] }).st.openLabel, "Still open");
  });
  it("the same context sentence is told once (two open commitments, one 'Earlier you said')", () => {
    const c = { ...fresh, candidateSection: "NOW", reasonCode: "OPEN_ASK", engagement: "established", party: elena, relationshipLabel: "Personal", title: "Deposit for the flat", reason: "Elena Ruiz asked you something that is still open.", draft: { state: "none", why: "NO_VERIFIED_ANSWER" } };
    const { st } = all(c, { open: openItems, evidence: [] });
    assert.equal((st.paras.join(" ").match(/Earlier you said you would follow up/g) || []).length, 1, st.paras.join(" "));
  });
  it("a payment instruction from an automated sender is never a request for an email reply, and is never said to be paid", () => {
    // Defensive shape: an ask read out of automated mail (party organisation, engagement notice, draft NOT_A_CONVERSATION).
    const c = { ...fresh, candidateSection: "NOW", reasonCode: "OPEN_ASK", engagement: "notice", party: { display: "casa-mar.example", kind: "organisation" }, relationshipLabel: "Automated sender",
      title: "Payment for deposit #2187 on booking #k15", reason: "casa-mar.example asked you something that is still open.", draft: { state: "none", why: "NOT_A_CONVERSATION" },
      recommendation: { move: "Reply to casa-mar.example yourself: Xaviour found nothing verified to answer with, so it will not draft this one." } };
    const d = { open: [{ kind: "ask", status: "open", party: "casa-mar.example", topics: [] }, { kind: "notice", status: "open", party: "casa-mar.example", topics: ["deposit_paid"] }], evidence: [], prepared: null };
    const { b, st, text } = all(c, d, [{ action: "defer", label: "Later" }]);
    assert.equal(b.kind.key, "money"); assert.equal(b.kind.label, "Payment · act on their site");
    assert.ok(!/waiting on your|is waiting on|\breply\b|answer is needed|your answer|haven’t answered/i.test(text.replace(/didn’t draft a reply: this isn’t a conversation to reply to|This isn’t a conversation to reply to\./g, "")), text);
    assert.match(b.recommends, /on their own site/); assert.match(b.you, /Xaviour can’t sign in, pay/);
    assert.ok(!/\b(is|was|been|already) paid\b|payment (is )?complete/i.test(text), "never says the payment was made");
    assert.equal(st.headline, "A payment notice from casa-mar.example");
    // Without a money code it is still something done on their side, not a reply.
    assert.equal(Br.kind(c, { open: [{ kind: "ask", party: "casa-mar.example", topics: [] }] }).key, "external");
    // A person's question about money stays a conversation.
    assert.equal(Br.kind({ ...c, engagement: "established", party: elena, draft: { state: "none", why: "NO_VERIFIED_ANSWER" } }, d).key, "request");
  });
  it("the new payment families (a deposit requested, a payment notice of unknown status) are money notices: never a reply, never paid, no time invented", () => {
    // Engine shapes (vnext/src/clientProjection.ts, 2026-11-13): both are NOTICE_KNOW in Worth knowing; a request is an obligation.
    const org = { display: "rentco.example", kind: "organisation" }, base = { ...fresh, candidateSection: "WORTH_KNOWING", reasonCode: "NOTICE_KNOW", party: org, relationshipLabel: "Automated sender", draft: { state: "none", why: "NOT_A_CONVERSATION" } };
    const notice = { ...base, engagement: "notice", title: "Payment for deposit #2187 on booking #k15", reason: "A deposit payment notice, not confirmed as paid. Worth knowing; nothing to decide.", recommendation: { move: "Nothing to do; worth knowing." } };
    const dn = { open: [{ kind: "notice", status: "open", party: "rentco.example", topics: ["payment_notice"] }], evidence: [], prepared: null };
    const n = all(notice, dn, [{ action: "acknowledge", label: "Got it" }]);
    // 2026-11-13 (later): unknown status is not "for your information: nothing for you to do" (the next test says what it is).
    assert.equal(n.b.kind.label, "Payment notice · status unknown");
    assert.equal(n.st.headline, "A deposit payment notice from rentco.example, not confirmed as paid");
    assert.match(n.b.happened, /^rentco\.example sent a payment notice about a deposit/);
    const asked = { ...base, engagement: "obligation", title: "Deposit payment instructions for booking 99", reason: "A deposit payment is requested. Worth knowing; nothing to decide.", recommendation: { move: "Pay on rentco.example's own site, if it is still owed." } };
    const da = { open: [{ kind: "notice", status: "open", party: "rentco.example", topics: ["payment_requested"] }], evidence: [], prepared: null };
    const a = all(asked, da, [{ action: "acknowledge", label: "Got it" }]);
    assert.equal(a.b.kind.label, "Payment · act on their site"); assert.equal(a.st.headline, "rentco.example asks for a deposit payment");
    assert.equal(Br.outcome(asked).text, "Pay on rentco.example's own site, if it is still owed");
    for (const x of [n, a]) {
      assert.ok(!/waiting on your|is waiting on|\breply to\b|answer is needed|your answer|Reply ready/i.test(x.text.replace(/didn’t draft a reply: this isn’t a conversation to reply to/g, "")), x.text);
      assert.ok(!/\b(is|was|been|already) paid\b|payment (is )?complete|due soon|\bDue \d|\bBy \d/i.test(x.text.replace(/not confirmed as paid/g, "")), x.text);
    }
    // Defensive shape (an ask read out of the same automated mail): still a payment on their site, by its family alone.
    for (const fam of ["payment_notice", "payment_requested"]) assert.equal(Br.kind({ ...notice, candidateSection: "NOW", reasonCode: "OPEN_ASK" }, { open: [{ kind: "ask", party: "rentco.example", topics: [] }, { kind: "notice", party: "rentco.example", topics: [fam] }] }).key, "money", fam);
  });
  it("a payment notice of unknown status is never 'nothing to do': the next step is to open the message, and Focus leads with it", () => {
    const org = { display: "rentco.example", kind: "organisation" }, base = { ...fresh, candidateSection: "WORTH_KNOWING", reasonCode: "NOTICE_KNOW", attentionLevel: "MUST_KNOW", party: org, relationshipLabel: "Automated sender", engagement: "notice", draft: { state: "none", why: "NOT_A_CONVERSATION" },
      title: "Payment for deposit #2187 on booking #k15", correctionOptions: [{ correction: "already_handled", label: "Already handled" }] };
    const dn = { open: [{ kind: "notice", status: "open", party: "rentco.example", topics: ["payment_notice"] }], evidence: [], prepared: null }, offered = [{ action: "acknowledge", label: "Got it" }];
    const UNSURE = "A deposit payment notice, not confirmed as paid. Worth knowing; nothing to decide.";
    // Whatever move the server sends for it (an older server still says "Nothing to do"), the client does not conclude that.
    for (const move of ["Nothing to do; worth knowing.", "Open the message to check whether anything is still owed."]) {
      const c = { ...base, reason: UNSURE, recommendation: { move } }, x = all(c, dn, offered);
      assert.equal(Br.outcome(c).text, "Open the message to check whether anything is still owed");
      assert.equal(Br.outcome(c).owner, "you");
      assert.equal(x.st.next, "Open the message to check whether anything is still owed.");
      assert.equal(x.st.headline, "A deposit payment notice from rentco.example, not confirmed as paid");
      assert.equal(x.b.kind.key, "money"); assert.equal(x.b.kind.label, "Payment notice · status unknown");
      assert.ok(!/nothing to do|nothing for you to do|nothing needed|asks nothing of you|Nothing —/i.test(x.text.replace(JSON.stringify(move).slice(1, -1), "")), x.text);
      assert.ok(!/\b(is|was|been|already) paid\b|payment (is )?complete|due soon|\bis due\b|\bDue \d|\bBy \d|\bPay on\b/i.test(x.text.replace(/not confirmed as paid/g, "")), x.text);
      // Focus leads with the existing "Open full email", then the card's own actions, unchanged and in order.
      const k = Br.controls(c, offered);
      assert.equal(k.lead, "open_email");
      assert.equal(k.primary.label, "Got it"); assert.equal(k.surfaced.label, "Already handled"); assert.equal(k.state, "know");
    }
    // Once the server's sentence says it was paid (a receipt, or body evidence both readers confirmed), it is informational again.
    const paid = { ...base, reason: "A deposit was paid. Worth knowing; nothing to decide.", recommendation: { move: "Nothing to do; worth knowing." } }, pd = all(paid, dn, offered);
    assert.equal(Br.outcome(paid).text, "Nothing to do"); assert.equal(pd.b.kind.key, "info"); assert.equal(pd.st.next, null); assert.equal(Br.controls(paid, offered).lead, null);
    // A confirmed receipt says so in Focus too (the card row already does), by its own family or by the server's sentence
    // on a notice whose body evidence confirmed it; it is never told as "not confirmed" beside "was paid".
    for (const topic of ["deposit_paid", "payment_notice"]) {
      const r = all({ ...paid, title: "Deposit received — thank you" }, { open: [{ kind: "notice", status: "open", party: "rentco.example", topics: [topic] }], evidence: [], prepared: null }, offered);
      assert.equal(r.st.headline, "rentco.example says a deposit was paid: nothing for you to do", topic);
      assert.match(r.b.happened, /^rentco\.example says a deposit was paid/, topic);
      assert.ok(!/not confirmed|does not say the payment was made|still owed/i.test(r.text), r.text);
      assert.equal(r.st.next, null); assert.equal(r.b.kind.label, "Billing notice · for your information");
    }
    // A closed one never leads with anything; other cards lead with nothing new.
    assert.equal(Br.controls({ ...base, reason: UNSURE, candidateSection: "HANDLED", reasonCode: "NOTICE_ACKNOWLEDGED" }, []).lead, null);
    assert.equal(Br.controls({ ...base, reason: "A deposit payment is requested. Worth knowing; nothing to decide.", engagement: "obligation" }, offered).lead, null);
  });
  it("a draft's unsupported claim is never told as a fact; an uncertain card stays uncertain in headline, outcome and recommendation", () => {
    // A flagged draft (Guardian UNSUPPORTED_CLAIM, on the card and the detail): its sentences are not in the narrative.
    const flagged = { ...fresh, candidateSection: "NOW", reasonCode: "OPEN_ASK", engagement: "established", party: elena, relationshipLabel: "Personal", title: "Deposit for the flat",
      reason: "Elena Ruiz is waiting on you. A reply is prepared for you to check.", draft: { state: "ready", why: null }, preparedAction: { guardian: { verdict: "REPLAN", codes: ["UNSUPPORTED_CLAIM"] } } };
    const d = { open: [{ kind: "ask", status: "open", party: "Elena Ruiz", topics: [] }], evidence: [], prepared: { draft: "Hi Elena, the deposit has been paid. See you Sunday.", guardian: { verdict: "REPLAN", codes: ["UNSUPPORTED_CLAIM"] } } };
    const b = Br.brief(flagged, d, [], true), st = Br.story(flagged, d, b, () => null);
    assert.ok(!/deposit has been paid|See you Sunday/.test(JSON.stringify([st, b.recommends, b.matters, b.you, b.xaviour])), JSON.stringify(st));
    assert.deepEqual(b.check.claims, ["Hi Elena, the deposit has been paid.", "See you Sunday."]);   // still listed for the composer's own warning
    assert.equal(b.leadReply, false); assert.equal(Br.state(flagged), "judgment");
    // The card alone (the list row, and Focus before the detail arrives) already reads unsure, not "waiting on your reply".
    assert.ok(!/Waiting on your reply|Reply ready/.test(Br.headline(flagged) + Br.outcome(flagged).text), Br.headline(flagged) + " | " + Br.outcome(flagged).text);
    assert.ok(!/is waiting on your answer/.test(st.headline + st.paras.join(" ")));
    // Engagement "uncertain" with an unknown relationship (scenario: the Sent lookup failed).
    const unc = { ...fresh, candidateSection: "DECIDE", reasonCode: "OPEN_ASK", engagement: "uncertain", relationship: { basis: "unknown" }, party: { display: "ines@quayside.example", kind: "person" }, relationshipLabel: "Not known to Xaviour",
      title: "Renewal terms for Quayside", reason: "ines@quayside.example asked you something that is still open.", draft: { state: "none", why: "RELATIONSHIP_UNKNOWN" },
      recommendation: { move: "ines@quayside.example asked you: Go through the renewal terms. Xaviour couldn't check whether you've written to them before, so it drafts nothing. Decide whether it needs your answer." } };
    const u = all(unc, { open: [{ kind: "ask", status: "open", party: "ines@quayside.example", topics: [] }], evidence: [], prepared: null }, [{ action: "defer", label: "Later" }]);
    assert.equal(Br.state(unc), "judgment"); assert.match(Br.headline(unc), /isn’t sure/);
    assert.ok(!/waiting on your|haven’t answered|answer is needed|Reply ready|review and send/i.test(u.text), u.text);
    // Even with a prepared reply on the card, an uncertain card never leads with it.
    const ub = Br.brief({ ...unc, preparedAction: {} }, { open: [], evidence: [], prepared: { draft: "Hi Ines", guardian: { verdict: "PASS", codes: [] } } }, [], true);
    assert.equal(ub.leadReply, false); assert.ok(!/Reply ready/.test(Br.outcome({ ...unc, preparedAction: {} }).text));
  });
  it("the controls are exactly what the card offers: task actions first, feedback only when the card offers it", () => {
    const now = { candidateSection: "NOW", reasonCode: "OPEN_ASK", engagement: "established", correctionOptions: ["not_mine", "someone_else_owns", "already_handled", "not_important", "xaviour_got_this_wrong"].map((correction) => ({ correction, label: correction })) };
    const offered = [{ action: "defer", label: "Later" }];
    const off = Br.controls(now, offered);
    assert.equal(off.feedback, null); assert.equal(off.primary, null); assert.deepEqual(off.decisions.map((a: { action: string }) => a.action), ["defer"]);
    assert.equal(off.surfaced.correction, "already_handled");
    assert.deepEqual(off.more.map((o: { correction: string }) => o.correction), ["not_mine", "someone_else_owns", "not_important", "xaviour_got_this_wrong"]);
    const on = Br.controls({ ...now, correctionOptions: [...now.correctionOptions, { correction: "xaviour_got_this_right", label: "Xaviour got this right" }] }, offered);
    assert.equal(on.feedback.right.correction, "xaviour_got_this_right"); assert.equal(on.feedback.wrong.correction, "xaviour_got_this_wrong");
    assert.deepEqual(on.more.map((o: { correction: string }) => o.correction), ["not_mine", "someone_else_owns", "not_important"]);
    // A handled card surfaces only its own "Bring back"; a card that does not offer a correction never shows it.
    const handled = Br.controls({ candidateSection: "HANDLED", reasonCode: "CLOSED", correctionOptions: [{ correction: "this_is_mine", label: "Bring back" }, { correction: "xaviour_got_this_wrong", label: "Xaviour got this wrong" }] }, []);
    assert.equal(handled.state, "closed"); assert.equal(handled.surfaced.label, "Bring back"); assert.equal(handled.primary, null); assert.equal(handled.feedback, null);
    assert.equal(Br.controls({ candidateSection: "NOW", reasonCode: "NOT_UNDERSTOOD", correctionOptions: [{ correction: "this_is_mine", label: "This is mine" }] }, [{ action: "mark_read", label: "I've read it" }]).surfaced, null);
    assert.equal(Br.controls({ candidateSection: "NOW", reasonCode: "NOTICE_ACTION", correctionOptions: [] }, [{ action: "acknowledge", label: "I've dealt with it" }, { action: "defer", label: "Later" }]).primary.action, "acknowledge");
  });
});
