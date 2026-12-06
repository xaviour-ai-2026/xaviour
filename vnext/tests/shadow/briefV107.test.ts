/**
 * Release 107 (18 Nov 2026): the server half of the reader-and-confirm pass.
 *   - People: one conversation from "Last 12 months in Gmail" opens in the reader. Only a Gmail thread id (hex) reaches
 *     Gmail, only by POST (never in a URL), and only on the Brief page.
 *   - "Already paid" closes a card for good: a closed card leaves the Brief on the server (HANDLED), so a refresh or a
 *     rebuild never brings it back into "Needs you".
 * Every name is invented.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { outsideLock } from "../../../apps/web/server/vnext/briefOutside.ts";
import { handle } from "../../src/api/handler.ts";
import { projectSituation } from "../../src/clientProjection.ts";
import { arrive, build, OBJECTS, SCENARIO, SESSION } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam" } as never;
const world = () => { const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return sys; };

test("People thread: only a hex Gmail thread id reaches Gmail, by POST, and only on the Brief page", async () => {
  const sys = world(), asked: string[] = [];
  const deps = { load: async () => ({ sys, session: sys.session }), threadMessage: async (_u: unknown, acc: string, t: string) => { asked.push(`${acc}|${t}`); return { status: 200, body: { subject: "Kick-off notes" } }; } };
  const at = (threadId: unknown, page = true) => outsideLock(USER, "POST", new URL("http://x/api/vnext/people/thread"), { threadId }, deps as never, page);
  for (const evil of ["../messages/abc", "18c2f0a1b2c3d4e5?format=raw", "18c2f0a1 b2c3", "in:anywhere", "abc", "g".repeat(16), "a".repeat(33), "", 12345678, null])
    assert.equal((await at(evil))?.status, 400, String(evil));
  assert.equal((await outsideLock(USER, "GET", new URL("http://x/api/vnext/people/thread?threadId=18c2f0a1b2c3d4e5"), undefined, deps as never, true))?.status, 405, "never in a URL");
  const ok = await at(" 18C2F0A1B2C3D4E5 ");
  assert.equal(ok?.status, 200);
  assert.deepEqual(asked, [`${sys.accounts[0]!.accountId}|18C2F0A1B2C3D4E5`]);
  assert.equal(await at("18c2f0a1b2c3d4e5", false), null, "off the Brief page the route does not exist (the caller answers 404)");
});

test("People thread: no connected account answers not-connected and reads nothing", async () => {
  const sys = world(); sys.accounts.length = 0;
  let read = 0;
  const deps = { load: async () => ({ sys, session: sys.session }), threadMessage: async () => { read++; return { status: 200, body: {} }; } };
  const r = await outsideLock(USER, "POST", new URL("http://x/api/vnext/people/thread"), { threadId: "18c2f0a1b2c3d4e5" }, deps as never, true);
  assert.notEqual(r?.status, 200);
  assert.equal(read, 0);
});

test("a closed card is HANDLED on the server, so the Brief never counts it as needing the owner", () => {
  const sys = world();
  const ids = (handle(sys, SESSION, "GET", "/api/vnext/situations", undefined).body as { situations: { situationId: string; candidateSection?: string }[] }).situations;
  const open = ids.find((c) => c.candidateSection !== "HANDLED")!;
  const v = (handle(sys, SESSION, "GET", `/api/vnext/situations/${open.situationId}`, undefined).body as { situation: { version: number } }).situation.version;
  assert.equal(handle(sys, SESSION, "POST", `/api/vnext/situations/${open.situationId}/decision`, { action: "acknowledge", close: true, version: v }).status, 200);
  const card = projectSituation(sys, SESSION, open.situationId)!;
  assert.equal(card.candidateSection, "HANDLED", "the page's filter (candidateSection !== 'HANDLED') keeps it out of Needs you");
});
