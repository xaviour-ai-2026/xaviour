/**
 * V4 browser smoke test against the synthetic vNext server (same endpoints and contracts as production, in-memory data,
 * nothing leaves the machine). Starts `src/api/server.ts` on a free port, drives /v4 headless (desktop and phone), and
 * exits non-zero on the first failed expectation or any page error.
 *   Run from vnext/: npm run smoke:v4      (@playwright/test is resolved from apps/web’s dev dependencies)
 * Covers: Today from the projection · Focus on the real detail · subtabs (Conversation storyline) · edit → approve posts edit then approve and
 * the outcome comes from the server · next decision · Waiting · Handled · Ask · Compose → prepare review.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(path.resolve(here, "../../apps/web/package.json"))("@playwright/test");
const port = await new Promise((r) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const server = spawn(process.execPath, ["--no-deprecation", "--import", "./tools/register.ts", "src/api/server.ts", "--port", String(port)], { cwd: path.resolve(here, ".."), stdio: "ignore" });
const BASE = `http://localhost:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
/* Poll a condition instead of a fixed pause (fixed pauses were the source of the occasional flake). */
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { try { if (await fn()) return true; } catch {} if (Date.now() > end) return false; await sleep(100); } };
const expect = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? ` · ${extra}` : ""}`); if (!ok) failed = true; };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + "/v4")).ok) break; } catch {} await sleep(200); }
  const browser = await chromium.launch();
  for (const dev of [{ n: "desktop", w: 1440, h: 900 }, { n: "phone", w: 390, h: 844, m: true }]) {
    const page = await browser.newPage({ viewport: { width: dev.w, height: dev.h }, isMobile: !!dev.m, hasTouch: !!dev.m });
    const errors = [], calls = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) calls.push(`${r.method()} ${u.pathname}`); });
    await page.goto(BASE + "/v4");
    await page.evaluate(() => fetch("/local/reset", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    await page.reload(); await sleep(1200);
    // Today's lanes (lead cards, person cards, tray rows) hold every decision when there are only a few.
    const cards = await page.locator("#view .lane [data-card]").count(), want = await page.evaluate(() => window.V4.decisions().length);
    expect(`${dev.n}: Today shows the projection's decisions`, cards > 0 && (cards === want || want > 8), `${cards} of ${want}`); // > 8: lanes show their first items
    const id = await page.evaluate(() => window.V4.S.cards.find((c) => c.preparedAction && ["NOW", "DECIDE"].includes(c.candidateSection))?.situationId);
    expect(`${dev.n}: a prepared reply exists`, !!id);
    // Production's list carries no prepared reply until the card is opened (prepare-on-open): strip it from the list copy.
    await page.evaluate((x) => { const c = window.V4.card(x); c.preparedAction = null; c.primaryAction = { action: "see_context", via: "detail" }; c.secondaryActions = (c.secondaryActions || []).filter((a) => a.action !== "review"); }, id);
    await page.click(`[data-card="${id}"] .c-title`);
    expect(`${dev.n}: Approve appears once the detail brings the prepared reply`, await until(async () => (await page.locator('[data-act="approve"]').count()) === 1));
    expect(`${dev.n}: Focus reads the detail`, calls.includes(`GET /api/vnext/situations/${id}`) && (await page.locator(".draft textarea").count()) === 1);
    const posted = () => calls.filter((c) => c === `POST /api/vnext/situations/${id}/decision`).length;
    // Safety: a bare Enter in Focus (focus outside a field or button) must never send; only a click or Enter on the button itself does.
    await page.keyboard.press("Enter"); await sleep(500);
    expect(`${dev.n}: Enter alone does not send`, posted() === 0 && (await page.locator('[data-act="approve"]').count()) === 1, `${posted()} decision posts`);
    await page.click('[data-ftab="conversation"]'); await sleep(200);
    expect(`${dev.n}: storyline renders`, (await page.locator(".story li").count()) > 1);
    await page.click('[data-ftab="summary"]'); await sleep(200);   // the prepared reply lives on Summary
    await page.fill(".draft textarea", (await page.inputValue(".draft textarea")) + "\nThanks.");
    await page.click('[data-act="approve"]');
    await until(async () => posted() === 2 && /Sent|Not done|switched off|changed/i.test(await page.locator(".actbar").textContent()));
    const decisions = calls.filter((c) => c === `POST /api/vnext/situations/${id}/decision`).length;
    expect(`${dev.n}: approve posts edit then approve`, decisions === 2, `${decisions}`);
    expect(`${dev.n}: outcome comes from the server`, /Sent|Not done|switched off|changed/i.test(await page.locator(".actbar").textContent()));
    expect(`${dev.n}: advances to the next decision`, await until(() => page.evaluate((x) => window.V4.S.focus?.id && window.V4.S.focus.id !== x, id)));
    await page.keyboard.press("Escape"); await sleep(400);
    await page.click(`${dev.m ? "#tabbar" : ".nav"} [data-go="waiting"]`); await sleep(400);
    expect(`${dev.n}: Waiting`, (await page.locator(".card[data-card]").count()) > 0);
    await page.click(`${dev.m ? "#tabbar" : ".nav"} [data-go="handled"]`); await sleep(800);
    expect(`${dev.n}: Handled`, (await page.locator(".hcard").count()) > 0);
    await page.click("#orbit-btn"); await sleep(200); await page.fill("#op-q", "What needs me now?"); await page.keyboard.press("Enter");
    expect(`${dev.n}: Ask answers from /api/vnext/ask`, await until(async () => calls.includes("POST /api/vnext/ask") && (await page.locator(".ans").count()) === 1));
    await page.keyboard.press("Escape"); await sleep(300);
    await page.evaluate(() => window.V4.openCompose()); await sleep(300);
    const who = await page.evaluate(() => window.V4.A.people(window.V4.S.cards)[0]?.name || "");
    await page.fill("#cmp-q", who.slice(0, 4)); await page.keyboard.press("Enter");
    await page.fill("#cmp-intent", "confirm the data location"); await page.click('[data-cmp="shape"]');
    if (await until(async () => (await page.locator('[data-cmp="prepare"]').count()) > 0, 3000)) await page.click('[data-cmp="prepare"]');
    expect(`${dev.n}: Compose → compose → prepare review`, await until(async () => calls.includes("POST /api/vnext/compose/prepare") && /Saved as a draft/.test(await page.textContent("#orbit-pop"))));
    expect(`${dev.n}: no page errors`, errors.length === 0, errors.join(" | "));
    await page.close();
  }
  await browser.close();
} catch (err) {
  console.log("FAIL", err instanceof Error ? err.message : err); failed = true;
} finally {
  server.kill();
}
process.exit(failed ? 1 : 0);
