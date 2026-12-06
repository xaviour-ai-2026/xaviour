/**
 * Client projection v1 on the frozen 3A-C corpus (97 Situations of real mail, replayed offline: no Gmail pull, no
 * database, no model). Skipped when the corpus file is absent: it is personal data kept only under vnext/.local.
 * What it proves: every Situation is projected once and deterministically, no level changes on the way to the client
 * (0 false CLEAR, MUST_KNOW stays visible), each level lands in its section with the right owner, no provider id
 * crosses the boundary, and every card's detail opens. Counts are pinned so a later change shows up as a diff.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { handle } from "../../src/api/handler.ts";
import type { SituationDetail } from "../../src/clientDetail.ts";
import { LEVEL, type ProjectionHeader, type SituationProjection } from "../../src/clientProjection.ts";
import { canvas } from "../../src/projection.ts";
import { DEFAULT_CORPUS, loadCorpusSystem } from "../../src/shadow/projectionCorpus.ts";

type List = { header: ProjectionHeader; situations: SituationProjection[] };
const skip = existsSync(DEFAULT_CORPUS) ? false : "frozen corpus not present (vnext/.local is personal data, kept local only)";

test("C1 frozen corpus: 86 Situations (97 messages' worth, after Phase 3G grouping) projected once each, deterministically, with no level changed", { skip }, async () => {
  const a = await loadCorpusSystem(), b = await loadCorpusSystem();
  const la = handle(a.sys, a.session, "GET", "/api/vnext/situations", null).body as List;
  const lb = handle(b.sys, b.session, "GET", "/api/vnext/situations", null).body as List;
  assert.equal(JSON.stringify(la), JSON.stringify(lb), "two replays project identically");
  assert.equal(la.situations.length, 86); // Phase 3G: 11 lifecycle/duplicate merges of the 97
  // No Situation disappears: the projected ids are exactly the replay's live Situations.
  assert.deepEqual(la.situations.map((s) => s.situationId).sort(), a.baseline.situations.map((s) => s.id).sort());
  // No level changes between Xaviour's attention and the client: the projection adds sections, never re-judges.
  const base = new Map(a.baseline.situations.map((s) => [s.id, LEVEL[s.attention]]));
  for (const s of la.situations) assert.equal(s.attentionLevel, base.get(s.situationId), `${s.situationId} level changed`);
  assert.deepEqual(la.header.attention, { NEEDS_YOU: 5, MUST_KNOW: 14, NOT_FULLY_UNDERSTOOD: 2, WATCHING: 8, QUIET: 57 }); // Phase 3G hardening: tips and plain invoices are routine
});

test("C2 frozen corpus: each level lands in its section with its owner; 0 false CLEAR; Live Now empty at replay time", { skip }, async () => {
  const { sys, session } = await loadCorpusSystem();
  const { header, situations } = handle(sys, session, "GET", "/api/vnext/situations", null).body as List;
  assert.deepEqual(header.counts, { Today: 18, Decide: 3, Waiting: 8, Tidy: 57 }); // Phase 3G hardening
  const rows = situations.map((s) => `${s.attentionLevel}:${s.reasonCode}>${s.section}/${s.nextMoveOwner}`);
  const tally: Record<string, number> = {};
  for (const r of rows) tally[r] = (tally[r] ?? 0) + 1;
  assert.deepEqual(tally, {
    "NEEDS_YOU:NOTICE_ACTION>Today/USER": 4,
    "NEEDS_YOU:CONFIRM_NOTICE_SETTLED>Decide/USER": 1,
    "MUST_KNOW:NOTICE_KNOW>Today/NONE": 13,
    "MUST_KNOW:EVENT_UPCOMING>Today/NONE": 1,
    "NOT_FULLY_UNDERSTOOD:NOT_UNDERSTOOD>Decide/UNKNOWN": 2,
    "WATCHING:WAITING_ON_OTHER>Waiting/OTHER": 8,
    "QUIET:MACHINE_NO_CONSEQUENCE>Tidy/NONE": 55,
    "QUIET:OWN_MAIL>Tidy/NONE": 1,
    "QUIET:EVENT_PASSED>Tidy/NONE": 1,
  });
  // 0 false CLEAR: anything to decide or to know keeps the canvas off CLEAR, and the header is the canvas.
  assert.equal(header.status, canvas(sys, session).status);
  assert.equal(header.status, "NEEDS_YOU");
  assert.ok(situations.filter((s) => s.section === "Tidy").every((s) => s.attentionLevel === "QUIET"));
  // Phase 3G: the registered event's "starts tomorrow" (4 Oct) is a dated worth-knowing within 24 hours of the replay time.
  assert.deepEqual(header.liveNow.map((l) => [l.kind, l.label]), [["deadline_soon", "Due today"]]);
});

test("C3 frozen corpus: no provider id or reference crosses the boundary, and every card's detail opens", { skip }, async () => {
  const { sys, session } = await loadCorpusSystem();
  const list = handle(sys, session, "GET", "/api/vnext/situations", null).body as List;
  const details = list.situations.map((s) => handle(sys, session, "GET", `/api/vnext/situations/${s.situationId}`, null));
  assert.ok(details.every((d) => d.status === 200));
  assert.ok(details.every((d) => (d.body as SituationDetail).timeline.length >= 1));
  const json = JSON.stringify(list) + JSON.stringify(details.map((d) => d.body));
  const ids = new Set(sys.log.events.filter((e) => e.source !== "user").flatMap((e) => [e.providerRef.objectId, e.providerRef.containerId, e.dedupeKey]));
  for (const id of ids) assert.ok(!json.includes(id), "a provider id crossed the boundary");
  assert.ok(!/providerRef|objectId|containerId|dedupeKey|"subject"/.test(json));
  assert.ok(!/"title":"[^"]*[^\s"]+@[^\s"]+\.[a-z]{2,}/i.test(json), "an address in a title");
  // Draft text and model-written labels never appear: the corpus has no prepared action, and "what" is not projected.
  assert.ok(list.situations.every((s) => s.preparedAction === null));
  assert.ok(!/"what"/.test(json));
});

test("C4 frozen corpus: corrections on the Waiting cards go where the contract says, and the canvas never turns CLEAR early", { skip }, async (t) => {
  const { sys, session } = await loadCorpusSystem();
  const list = () => handle(sys, session, "GET", "/api/vnext/situations", null).body as List;
  // Phase 3G: the six outreach copies from the confirmed address are the user's own, waiting on their recipients.
  const waiting = list().situations.filter((s) => s.section === "Waiting");
  assert.equal(waiting.length, 8);
  assert.ok(waiting.every((s) => s.waiting !== null && s.nextMoveOwner === "OTHER"));
  assert.ok(waiting.every((s) => s.correctionOptions.map((o) => o.correction).join() === "this_is_mine,already_handled,someone_else_owns,xaviour_got_this_wrong"));
  assert.ok(waiting.every((s) => s.correctionOptions.some((o) => o.label === "They already replied")));
  assert.equal(list().situations.filter((s) => s.reasonCode === "OWN_ADDRESS_UNPROVEN").length, 0);
  // "They already replied" closes a waited-on ask on the user's word; "This is mine" brings it in front of them.
  const [a, b] = waiting;
  assert.equal(handle(sys, session, "POST", `/api/vnext/situations/${a!.situationId}/correction`, { correction: "already_handled", version: a!.version }).status, 200);
  assert.equal(handle(sys, session, "POST", `/api/vnext/situations/${b!.situationId}/correction`, { correction: "this_is_mine", version: b!.version }).status, 200);
  const after = list();
  t.diagnostic(`after corrections: ${after.situations.filter((s) => s.situationId === a!.situationId || s.situationId === b!.situationId).map((s) => `${s.section}/${s.reasonCode}`).join(", ")}`);
  assert.equal(after.situations.find((s) => s.situationId === a!.situationId)!.section, "Tidy");
  assert.equal(after.situations.find((s) => s.situationId === b!.situationId)!.section, "Today");
  assert.notEqual(after.header.status, "CLEAR", "the notices and the rest still need the user");
  assert.equal(after.header.counts.Decide, 3);
});
