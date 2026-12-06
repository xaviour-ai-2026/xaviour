/**
 * Dock & Focus browser smoke test against the synthetic vNext server (production's endpoints and contracts, in-memory
 * data, local stand-ins for the model's revise and the classic Tidy plan; nothing leaves the machine). Starts
 * `src/api/server.ts` on a free port, drives /dock headless at desktop and phone size, saves a screenshot per state in
 * DOCK_SHOTS (default: tools/.dock-shots), and exits non-zero on the first failed expectation or any page error.
 *   Run from vnext/: npm run smoke:dock      (@playwright/test is resolved from apps/web’s dev dependencies)
 * Covers: real counts in the dock · one paged row of cards (3 desktop / 1 phone, position, no auto-move, kept on refresh,
 * arrow keys) · category → cards → Focus · newest original requested · revise → accept → Undo ·
 * Review & send posts edit then approve (and no key behind an open Ask can send), outcome and receipt from the server ·
 * a decision · "Already handled" → closed (no "Still open") → reload → "Bring back" · Tidy approve → Undo ·
 * settings page · Escape back out · no horizontal scroll on a phone.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(path.resolve(here, "../../apps/web/package.json"))("@playwright/test");
const SHOTS = process.env.DOCK_SHOTS || path.join(tmpdir(), "xaviour-dock-shots");
mkdirSync(SHOTS, { recursive: true });
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const serve = (p, ...flags) => spawn(process.execPath, ["--no-deprecation", "--import", "./tools/register.ts", "src/api/server.ts", ...flags, "--port", String(p)], { cwd: path.resolve(here, ".."), stdio: "ignore" });
const port = await freePort(), server = serve(port);
const BASE = `http://localhost:${port}`;
// The decision scenarios (src/api/scenarios.ts, invented people): they hold a person's open request with no prepared
// reply, which the demo mailbox above does not. Used only by the Focus-consistency section at the end.
const port2 = await freePort(), server2 = serve(port2, "--scenarios"), BASE2 = `http://localhost:${port2}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { try { if (await fn()) return true; } catch {} if (Date.now() > end) return false; await sleep(100); } };
const expect = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? ` · ${extra}` : ""}`); if (!ok) failed = true; };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + "/dock")).ok) break; } catch {} await sleep(200); }
  const browser = await chromium.launch();
  for (const dev of [{ n: "desktop", w: 1440, h: 900 }, { n: "phone", w: 390, h: 844, m: true }]) {
    const page = await browser.newPage({ viewport: { width: dev.w, height: dev.h }, isMobile: !!dev.m, hasTouch: !!dev.m });
    const errors = [], calls = [];
    const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${dev.n}-${name}.png`) });
    page.on("pageerror", (e) => errors.push(e.message));
    const asks = [];   // Ask request bodies: which context each question carried
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) calls.push(`${r.method()} ${u.pathname}`); if (u.pathname === "/api/vnext/ask") asks.push(r.postDataJSON()); });
    await page.goto(BASE + "/dock");
    await page.evaluate(() => fetch("/local/reset", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    await page.reload();
    await until(() => page.evaluate(() => window.Dock.S.loaded));
    const counts = await page.evaluate(() => ({ dock: [...document.querySelectorAll("#dock [data-cat] .badge")].map((b) => +b.textContent), today: window.Dock.cards("today").length, cards: document.querySelectorAll("#grid .card").length,
      now: window.DockLogic.countOf(window.Dock.S.cards, "NOW"), bar: document.getElementById("day").textContent, lede: document.getElementById("lede").textContent }));
    expect(`${dev.n}: Today shows every Today card; the dock's one count and the greeting's sentence agree on what needs you`,
      counts.cards === counts.today && counts.dock.length === 1 && counts.dock[0] === counts.now && counts.lede.startsWith(`${counts.now} `), JSON.stringify(counts));
    await shot("today");

    // td78 freshness: the top bar says when Gmail was last read, "checking" while a (background) refresh runs, and
    // "couldn't check" after a failed read; a later refresh never blanks the Dock to the first-read screen.
    const fresh = await page.evaluate(() => {
      const D = window.Dock, S = D.S, keep = { header: S.header, cards: S.cards }, phone = innerWidth <= 900, bar = () => (phone ? document.getElementById("fresh") : document.getElementById("day")).textContent;
      const at = new Date(Date.now() - 4 * 60_000).toISOString(), out = {};
      S.header = { ...keep.header, sync: { state: "idle", checkedAt: at, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true } }; D.render(); out.idle = bar();
      S.header = { ...S.header, sync: { ...S.header.sync, state: "checking", since: new Date().toISOString() } }; S.cards = []; D.render();
      out.checking = bar(); out.refreshStage = document.getElementById("grid").textContent;
      S.header = { ...S.header, sync: { ...S.header.sync, state: "degraded", lastError: "transient_failure" } }; S.cards = keep.cards; D.render(); out.degraded = bar();
      out.visible = getComputedStyle(document.getElementById(phone ? "fresh" : "day")).display !== "none";
      Object.assign(S, keep); D.render();
      return out;
    });
    expect(`${dev.n}: the Dock says when Gmail was last checked (top bar on desktop, under the heading on a phone)`, /Gmail checked \d/i.test(fresh.idle) && fresh.visible, fresh.idle);
    expect(`${dev.n}: a refresh shows "checking Gmail…" and never the first-read screen`, /checking Gmail…/i.test(fresh.checking) && !/First read|Reading your mail/.test(fresh.refreshStage), `${fresh.checking} | ${fresh.refreshStage.slice(0, 60)}`);
    expect(`${dev.n}: a failed read is said honestly`, /couldn’t check Gmail since \d/i.test(fresh.degraded), fresh.degraded);

    // The Calm stage: a greeting, one calm column of rows (never side by side), and it stays where it is.
    const calm = await page.evaluate(() => ({ h1: document.getElementById("title").textContent, tabs: [...document.querySelectorAll("#dock [data-cat]")].map((b) => b.textContent.trim().replace(/\d+$/, "")),
      cols: new Set([...document.querySelectorAll("#grid .card")].map((c) => Math.round(c.getBoundingClientRect().left))).size, orb: !!document.getElementById("xavBtn") }));
    expect(`${dev.n}: Calm Dock: a greeting, Today · Catch up · Waiting · People · Tidy, one column, the Ask orb`,
      /^Good (morning|afternoon|evening)\.$/.test(calm.h1) && calm.tabs.join("|") === "Today|Catch up|Waiting|People|Tidy" && calm.cols === 1 && calm.orb, JSON.stringify(calm));
    // Catch up: what is only worth knowing, grouped; a group opens the two-pane pop-up; the card's own action acknowledges it.
    await page.click('#dock [data-cat="catchup"]'); await sleep(300);
    const worth = await page.evaluate(() => window.DockLogic.countOf(window.Dock.S.cards, "WORTH_KNOWING"));
    if (worth) {
      await page.click("[data-group]");
      expect(`${dev.n}: a Catch up group opens with its cards and the card's own action`, await until(async () => (await page.locator(".cd-panel .cd-tline").count()) >= 1 && (await page.locator(".cd-panel [data-gopen]").count()) === 1));
      await page.keyboard.press("Escape");
      expect(`${dev.n}: Escape closes the group`, await until(async () => (await page.locator(".cd-panel").count()) === 0));
    }
    // People: a directory; choosing a person shows what is open with them.
    await page.click('#dock [data-cat="people"]'); await sleep(300);
    expect(`${dev.n}: People lists who has something open, with their cards`, (await page.locator(".cd-pbtn").count()) >= 1 && (await page.locator(".cd-person .card").count()) >= 1);
    await page.fill("#peopleQ", "zzzz-nobody"); await sleep(200);
    expect(`${dev.n}: People search filters`, (await page.locator(".cd-pbtn").count()) === 0);
    await page.fill("#peopleQ", ""); await page.click('#dock [data-cat="today"]'); await sleep(300);

    // Category → cards → Focus on the card with a prepared reply (production prepares it on open; the detail carries it).
    const id = await page.evaluate(() => window.Dock.cards("today").find((c) => c.preparedAction)?.situationId);
    expect(`${dev.n}: a prepared reply exists`, !!id);
    await page.click(`.card[data-id="${id}"] h3`);
    expect(`${dev.n}: Focus reads the detail and shows Xaviour's draft`, await until(async () => calls.includes(`GET /api/vnext/situations/${id}`) && (await page.locator("#draftBody").count()) === 1));
    expect(`${dev.n}: one draft, one instruction field, no preset tone buttons or unsupported actions`, (await page.locator("text=Reply all").count()) === 0 && (await page.locator("#aiAsk").count()) === 1 && (await page.locator("[data-ask-quick]").count()) === 0);
    expect(`${dev.n}: Insights first: a briefing, and no original fetched on open`, (await page.locator(".insight > p").count()) >= 1 && !calls.some((c) => c.startsWith(`GET /api/vnext/situations/${id}/source/`)));
    await page.click('[data-ftab="original"]');
    expect(`${dev.n}: the Original email tab fetches the original from Gmail`, await until(async () => calls.some((c) => c.startsWith(`GET /api/vnext/situations/${id}/source/`)) && (await page.locator(".msg-b").count()) >= 1));
    await page.click('[data-ftab="insights"]');
    await sleep(800); await shot("focus");                       // after the card → Focus morph settles

    // A bare Enter must never send.
    const posts = () => calls.filter((c) => c === `POST /api/vnext/situations/${id}/decision`).length;
    await page.evaluate(() => document.activeElement?.blur());   // a bare Enter: focus outside any field or button (as V4's check)
    await page.keyboard.press("Enter"); await sleep(300);
    expect(`${dev.n}: Enter alone does not send`, posts() === 0);

    // Tell Xaviour what to change → accept → Undo restores; then accept again and send.
    await page.fill("#aiAsk", "Make it more formal"); await page.press("#aiAsk", "Enter");
    expect(`${dev.n}: a revision is proposed for review`, await until(async () => (await page.locator(".rev").count()) === 1));
    await shot("revision");
    await page.click('[data-rev="accept"]');
    expect(`${dev.n}: accepting makes it your draft`, /Dear/.test(await page.inputValue("#draftBody")));
    await page.click("[data-draft-undo]");
    expect(`${dev.n}: Undo restores Xaviour's text`, !/^Dear/.test(await page.inputValue("#draftBody")));
    await page.fill("#aiAsk", "Make it more formal"); await page.press("#aiAsk", "Enter"); await until(async () => (await page.locator(".rev").count()) === 1);
    await page.click('[data-rev="accept"]');
    await page.click('[data-act="review"]');
    expect(`${dev.n}: Review & send asks for confirmation first`, (await page.locator('[data-act="send"]').count()) === 1 && posts() === 0);
    await shot("confirm");
    // Send safety (pre-release S2): with Ask open over "Confirm & send", no key may reach the page behind — not ⌘/Ctrl+Enter
    // with focus in Ask's field, nor with focus outside it (Ask's field is disabled while it answers), nor the arrows.
    await page.click("[data-ask-here]");
    expect(`${dev.n}: Ask opens over Confirm & send`, await until(() => page.evaluate(() => window.Dock.S.askv?.open && document.activeElement?.id === "askQ")));
    const behind = await page.evaluate(() => window.Dock.S.open);
    for (const k of ["Meta+Enter", "Control+Enter"]) await page.press("#askQ", k);
    await page.evaluate(() => document.activeElement?.blur());
    for (const k of ["Meta+Enter", "Control+Enter", "ArrowRight", "j"]) await page.keyboard.press(k);
    await sleep(400);
    expect(`${dev.n}: no shortcut reaches the page behind Ask (zero send requests)`, posts() === 0 && (await page.evaluate(() => window.Dock.S.open)) === behind && (await page.evaluate(() => window.Dock.S.askv.open)), `${posts()} posts`);
    await page.focus("#askQ"); await page.keyboard.type("Who owns it?");
    expect(`${dev.n}: typing in Ask still works`, (await page.inputValue("#askQ")) === "Who owns it?");
    await page.keyboard.press("Enter");
    expect(`${dev.n}: Ask in Focus asks about this situation, and answers`, await until(async () => asks.at(-1)?.situationId === id && ((await page.locator(".ask-turn:last-child .ask-a").textContent().catch(() => "")) || "").trim().length > 0) && posts() === 0, JSON.stringify(asks.at(-1)));
    await page.keyboard.press("Escape");
    expect(`${dev.n}: Escape closes Ask back to Confirm & send`, await until(() => page.evaluate(() => !window.Dock.S.askv.open && document.activeElement?.matches("[data-ask-here]"))) && (await page.locator('[data-act="send"]').count()) === 1 && posts() === 0);
    // After Ask closes the keyboard is the page's again: on a desktop ⌘+Enter confirms the send; a phone taps.
    if (dev.m) await page.click('[data-act="send"]'); else await page.keyboard.press("Meta+Enter");
    expect(`${dev.n}: send posts edit then approve`, await until(() => posts() === 2), `${posts()}`);
    expect(`${dev.n}: outcome and receipt come from the server`, await until(async () => /Sent|Already sent/.test(await page.locator(".ready").textContent()) && /Receipt/.test(await page.locator(".ready").textContent())));
    await shot("receipt");

    // A decision the card offers, with the server's words.
    await page.click('[data-act="next"]');
    await until(() => page.evaluate((x) => window.Dock.S.open && window.Dock.S.open !== x, id));
    const deferable = await page.locator('[data-do="defer"]').count();
    if (deferable) { await page.click('[data-do="defer"]'); expect(`${dev.n}: a decision answers with the server's words`, await until(async () => /Back tomorrow|Done/.test((await page.locator(".ready").textContent()) || ""))); }
    await page.keyboard.press("Escape");
    expect(`${dev.n}: Escape leaves Focus`, await until(() => page.evaluate(() => !window.Dock.S.open)));

    // Ask Xaviour from the dock's +: the existing /api/vnext/ask answers in plain text; Escape closes it.
    await page.click("#xavBtn");
    expect(`${dev.n}: Ask opens from the dock`, await until(() => page.locator("#askQ").count().then((n) => n === 1)));
    await page.fill("#askQ", "Who am I waiting on?"); await page.keyboard.press("Enter");
    expect(`${dev.n}: Ask answers from what Xaviour read`, await until(async () => ((await page.locator(".ask-turn:last-child .ask-a").textContent().catch(() => "")) || "").trim().length > 0));
    expect(`${dev.n}: Ask from the dock asks about the day, not the situation opened before`, asks.at(-1)?.question === "Who am I waiting on?" && asks.at(-1)?.situationId === undefined, JSON.stringify(asks.at(-1)));
    await page.keyboard.press("Escape");
    expect(`${dev.n}: Escape closes Ask, the conversation is kept`, await until(() => page.evaluate(() => !window.Dock.S.askv.open && window.Dock.S.askv.turns.length >= 2)));

    // New email: "@name" becomes a chip, the words stay the instruction, Xaviour drafts, nothing is saved before Review.
    const who = await page.evaluate(() => window.V4API.people(window.Dock.S.cards)[0]?.name);
    if (who) {
      // The dock's + is the one way in (New email · Ask Xaviour); the top bar has no compose button of its own.
      expect(`${dev.n}: one compose entry point`, (await page.locator("#newBtn").count()) === 0);
      await page.click("#dockPlus"); await page.click("#newBtn"); await page.focus("#nwIntent");
      await page.keyboard.type(`@${who.slice(0, 3)}`);
      expect(`${dev.n}: @ suggests a known person`, await until(async () => (await page.locator(".nw-say .mention [role=option]").count()) >= 1));
      await page.keyboard.press("Enter"); await page.keyboard.type("thank them and suggest Friday afternoon");
      const nw = await page.evaluate(() => ({ to: window.Dock.S.nw.to.length, intent: window.Dock.S.nw.intent }));
      expect(`${dev.n}: the person is a chip, the instruction has no @`, nw.to === 1 && !/@/.test(nw.intent) && /Friday/.test(nw.intent), JSON.stringify(nw));
      await page.click('[data-nw="shape"]');
      expect(`${dev.n}: Xaviour's draft appears to edit`, await until(async () => (await page.locator("#nwBody").count()) === 1));
      expect(`${dev.n}: nothing saved to Gmail before Review`, !calls.some((c) => c === "POST /api/vnext/compose/prepare"));
      await shot("new-email");
      await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
      expect(`${dev.n}: Escape closes the new email`, await until(() => page.evaluate(() => !window.Dock.S.nw)));
    }

    // Tidy: the plan, an approved job, its receipt, Undo.
    await sleep(700);
    await page.evaluate(() => window.Dock.go("tidy"));
    expect(`${dev.n}: Tidy reads the cleanup plan`, await until(async () => (await page.locator('[data-tidy="review"]').count()) === 1 && calls.includes("GET /api/data")));
    await shot("tidy");
    await page.click('[data-tidy="review"]'); await page.click('[data-tidy="start"]');
    expect(`${dev.n}: an approved cleanup runs and offers Undo`, await until(async () => (await page.locator('[data-tidy="undojob"]').count()) === 1));
    await page.click('[data-tidy="undojob"]');
    expect(`${dev.n}: Undo cleanup restores`, await until(async () => /Undone/.test(await page.locator(".tidy-card h3").first().textContent()), 8000));

    // Settings is a page: the stage and dock step aside, Escape returns focus to the avatar.
    await page.click("#meBtn");
    expect(`${dev.n}: settings opens as its own view`, await page.evaluate(() => !document.getElementById("settings").hidden && getComputedStyle(document.getElementById("stage")).display === "none"));
    await shot("settings");
    await page.keyboard.press("Escape");
    expect(`${dev.n}: Escape closes settings to the avatar`, await page.evaluate(() => document.getElementById("settings").hidden && document.activeElement.id === "meBtn"));
    expect(`${dev.n}: no sideways scroll`, (await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0);
    expect(`${dev.n}: no page errors`, errors.length === 0, errors.join(" | "));
    await page.close();
  }
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE2 + "/dock")).ok) break; } catch {} await sleep(200); }
  for (const dev of [{ n: "desktop", w: 1440, h: 900 }, { n: "phone", w: 390, h: 844, m: true }]) {
    const page = await browser.newPage({ viewport: { width: dev.w, height: dev.h }, isMobile: !!dev.m, hasTouch: !!dev.m });
    const errors = [], calls = [];
    const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${dev.n}-${name}.png`) });
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) calls.push(`${r.method()} ${u.pathname}`); });
    await page.goto(BASE2 + "/dock");
    await page.evaluate(() => fetch("/local/reset", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    await page.reload();
    await until(() => page.evaluate(() => window.Dock.S.loaded));
    // Focus consistency (2026-11-13): "Already handled" is a visible button on a person's open request (no detour through
    // "Something's not right?"); afterwards Focus shows the server's closed state with the re-read detail and never
    // "Still open"; a reload keeps it handled; from "Looked after for you" the card's own "Bring back" returns it to Today.
    const pid = await page.evaluate(() => window.Dock.cards("today").find((c) => c.candidateSection === "NOW" && c.reasonCode === "OPEN_ASK" && c.party?.kind === "person" && !c.preparedAction && (c.correctionOptions || []).some((o) => o.correction === "already_handled"))?.situationId);
    expect(`${dev.n}: a person's open request is in Today`, !!pid);
    if (pid) {
      await page.click(`.card[data-id="${pid}"] h3`);
      expect(`${dev.n}: "Already handled" and "Remind me tomorrow" are buttons, with "Something's not right?" still closed`, await until(async () => (await page.locator('.respond [data-fix="already_handled"]').count()) === 1 && (await page.locator('.respond [data-do="defer"]').count()) === 1 && (await page.getAttribute('[data-act="alts"]', "aria-expanded")) === "false"));
      // A FAILED request (the server answers 500): the card keeps its previous state, the panel says so, the buttons work again.
      const FIX = "**/api/vnext/situations/*/correction", fixPosts = () => calls.filter((c) => c === `POST /api/vnext/situations/${pid}/correction`).length;
      await page.route(FIX, (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal_error"}' }));
      await page.click('.respond [data-fix="already_handled"]');
      expect(`${dev.n}: a failed "Already handled" shows a clear error in the panel`, await until(async () => fixPosts() === 1 && ((await page.locator(".respond .cmp-err").textContent().catch(() => "")) || "").trim().length > 0), await page.locator(".respond .cmp-err").textContent().catch(() => "no error shown"));
      const failView = await page.evaluate((x) => ({ sec: window.Dock.card(x)?.candidateSection, today: window.Dock.cards("today").some((c) => c.situationId === x), receipt: document.querySelectorAll(".respond .ready").length, kind: document.querySelector(".kind-k")?.textContent || "",
        busy: window.Dock.S.busy, btn: document.querySelector('.respond [data-fix="already_handled"]')?.textContent.trim(), off: document.querySelectorAll(".respond button:disabled").length }), pid);
      expect(`${dev.n}: after the failure the card is still open in Today: no receipt, not told as closed`, failView.sec === "NOW" && failView.today && failView.receipt === 0 && !/^Closed/.test(failView.kind), JSON.stringify(failView));
      expect(`${dev.n}: after the failure the buttons are usable again`, !failView.busy && failView.btn === "Already handled" && failView.off === 0, JSON.stringify(failView));
      await shot("failed");
      await page.unroute(FIX);
      // While the request is in flight (held ~600 ms): the pressed control says "Saving…" and every control is disabled.
      await page.route(FIX, async (route) => { await sleep(600); await route.continue(); });
      const before = calls.length;
      await page.click('.respond [data-fix="already_handled"]');
      const pending = await page.evaluate(() => ({ btn: document.querySelector('.respond [data-fix="already_handled"]')?.textContent.trim(), on: [...document.querySelectorAll(".respond [data-do], .respond [data-fix]")].filter((b) => !b.disabled).map((b) => b.textContent.trim()), err: document.querySelectorAll(".respond .cmp-err").length, receipt: document.querySelectorAll(".respond .ready").length }));
      expect(`${dev.n}: while saving, the pressed control says "Saving…", every decision and correction is disabled ("Open full email" only reads), and the earlier error is gone`, pending.btn === "Saving…" && pending.on.length === 0 && pending.err === 0 && pending.receipt === 0, JSON.stringify(pending));
      await shot("saving");
      expect(`${dev.n}: the receipt says Closed, from the server`, await until(async () => /Closed/.test((await page.locator(".ready").textContent()) || "")));
      await page.unroute(FIX);
      const after = calls.slice(before), post = after.indexOf(`POST /api/vnext/situations/${pid}/correction`);
      expect(`${dev.n}: Focus re-reads the detail after the server confirms`, post >= 0 && after.indexOf(`GET /api/vnext/situations/${pid}`, post) > post, after.join(", "));
      const closedView = await page.evaluate((x) => ({ sec: window.Dock.card(x)?.candidateSection, text: document.querySelector(".read-in").textContent, label: document.querySelector(".open-k")?.textContent || "", back: document.querySelector('.respond [data-act="forget"]')?.textContent.trim() }), pid);
      expect(`${dev.n}: closed everywhere: no "Still open", no "waiting on your answer"; the card's own "Bring back" is offered`, closedView.sec === "HANDLED" && !/Still open|waiting on your answer/.test(closedView.text) && /^Closed/.test(await page.locator(".kind-k").textContent()) && closedView.label !== "Still open" && closedView.back === "Bring back", JSON.stringify(closedView).slice(0, 300));
      await shot("closed");
      await page.reload(); await until(() => page.evaluate(() => window.Dock.S.loaded));
      expect(`${dev.n}: after a reload it is still handled, and out of Today`, await page.evaluate((x) => window.Dock.card(x)?.candidateSection === "HANDLED" && !window.Dock.cards("today").some((c) => c.situationId === x), pid));
      // Its group under "Looked after for you" (Today lists the largest five groups; scroll to it if listed, else it is opened by its key).
      const key = await page.evaluate((x) => { const h = window.Dock.S.cards.filter((c) => c.candidateSection === "HANDLED"); return window.DockCalm.groups(h).find((g) => g.cards.some((c) => c.situationId === x))?.key; }, pid);
      const listed = await page.locator(`[data-group="h:${key}"]`).count();
      expect(`${dev.n}: the closed card's group is listed under "Looked after for you"`, listed === 1, String(key));
      if (listed) {
        await page.click(`[data-group="h:${key}"]`); await page.click(`.cd-panel [data-gsel="${pid}"]`); await page.click(`.cd-panel [data-gopen="${pid}"]`);
        expect(`${dev.n}: reopened from "Looked after": told as closed, with "Bring back" as a button`, await until(async () => (await page.locator('.respond [data-fix="this_is_mine"]').textContent().catch(() => "")).trim() === "Bring back" && !/Still open/.test(await page.locator(".read-in").textContent())));
        await page.click('.respond [data-fix="this_is_mine"]');
        expect(`${dev.n}: "Bring back" returns it to Today`, await until(() => page.evaluate((x) => window.Dock.cards("today").some((c) => c.situationId === x), pid)));
      }
      await page.keyboard.press("Escape");
      expect(`${dev.n}: Escape leaves Focus again`, await until(() => page.evaluate(() => !window.Dock.S.open)));
    }
    expect(`${dev.n}: no page errors (Focus consistency)`, errors.length === 0, errors.join(" | "));
    await page.close();
  }
  await browser.close();
} catch (e) { console.log(`FAIL stopped: ${e.message}`); failed = true; }
finally { server.kill(); server2.kill(); }
console.log(failed ? "\nSMOKE FAILED" : "\nSMOKE OK"); process.exit(failed ? 1 : 0);
