/**
 * Release 103 (17 Nov 2026): the server half of XAV-71 and the v12 "I was not sure about N" queue.
 *   - The Brief reading's confidence ("guess") travels from the stored reading through a rebuild to the card, so the
 *     page can ask instead of counting a guess as "needs you".
 *   - A rebuild reports where its time goes (content-free), so the slow part can be measured in production.
 *   - The boot warm-up is harmless without a pilot, and /api/ready never waits on a warm-up that was not started.
 * Every name is invented.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { warmedOrCapped, warmPilot } from "../../../apps/web/server/vnext/data.ts";
import { projectSituation } from "../../src/clientProjection.ts";
import { rebuild, snapshotState } from "../../src/state/durable.ts";
import { arrive, build, OBJECTS, SCENARIO, SELF, SESSION } from "../fixture.ts";

const NOW = "2026-10-01T10:00:00.000Z";

test("a guessed reading reaches the card as confidence 'guess'; a clear one does not ask", () => {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const ev = sys.log.byObject("m1")!.id;
  const { state, ids } = snapshotState(sys, [{ accountId: OBJECTS.m1!.accountId, email: SELF }]);
  const durable = ids.toDurable.get(ev)!;
  const reading = { eventId: durable, tier: "needs_owner", kindOfThing: "message_from_a_person", stakes: "ordinary", timelyKind: "none", timelyMoment: null, action: "respond_or_act", deadline: null, consequence: "a_person_is_waiting", settles: "no" };
  for (const [confidence, want] of [["guess", "guess"], ["clear", "clear"], [undefined, undefined]] as const) {
    const r = rebuild({ ...state, briefReadings: [{ ...reading, ...(confidence ? { confidence } : {}) }] }, { now: NOW, island: true });
    const mem = r.ids.toMemory.get(durable)!, card = projectSituation(r.sys, SESSION, r.sys.correlator.situationOf(mem)!)!;
    assert.equal(card.brief?.confidence, want, `stored confidence ${confidence}`);
  }
});

test("a rebuild reports where its time went, in whole milliseconds", () => {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const { state } = snapshotState(sys, [{ accountId: OBJECTS.m1!.accountId, email: SELF }]);
  const { report } = rebuild(state, { now: NOW });
  assert.deepEqual(Object.keys(report.ms ?? {}).sort(), ["catchup", "events", "island", "journal", "pending", "versions"]);
  for (const v of Object.values(report.ms!)) assert.ok(Number.isInteger(v) && v >= 0);
});

test("the boot warm-up: no pilot configured, nothing to wait for", async () => {
  await warmPilot({});
  assert.equal(await warmedOrCapped(), true, "/api/ready answers ready at once");
  // Next builds data.ts twice (instrumentation and routes): the warm-up and the background-build bookkeeping must live
  // on the one shared global, or /api/ready would never see the warm-up (review of 103).
  const shared = (globalThis as { __xaviourVnext?: Record<string, unknown> }).__xaviourVnext!;
  for (const k of ["entries", "locks", "warming", "again", "inBuild", "lastActive", "warm"]) assert.ok(shared[k], k);
  assert.ok((shared.warm as { done: unknown }).done, "the warm-up is recorded where every copy of the module sees it");
});

test("XAV-71: the boot profile summary names functions, bundle positions and milliseconds only", async () => {
  const { summarise } = await import("../../../apps/web/server/vnext/bootProfile.ts");
  const frame = (id: number, fn: string, url: string, line: number, children: number[] = []) => ({ id, callFrame: { functionName: fn, url, lineNumber: line, columnNumber: 4 }, children });
  const out = summarise({
    nodes: [frame(1, "(root)", "", 0, [2]), frame(2, "processPending", "/app/apps/web/.next/server/chunks/8947.js", 9, [3]), frame(3, "j", "/app/apps/web/.next/server/chunks/8947.js", 9), frame(4, "readFile", "node:fs", 1)],
    samples: [3, 3, 2, 4], timeDeltas: [4000, 4000, 2000, 9000],
  });
  assert.match(out, /^self: 8ms j@8947\.js:10:5 \| 2ms processPending@8947\.js:10:5 \|\| total: 10ms processPending@8947\.js:10:5 \| 8ms j@8947\.js:10:5$/);
  assert.doesNotMatch(out, /readFile|node:fs/, "node internals are left out");
});
