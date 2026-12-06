/**
 * Phase 6 backfill candidates: open cards only, newest message from someone else, not already read, bounded; "Needs you"
 * cards whatever their age and first (the backlog), other open cards only from the last 14 days.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionOf } from "../src/attention.ts";
import { backfillCandidates } from "../src/brief/backfill.ts";
import { arrive, build, OBJECTS, SCENARIO } from "./fixture.ts";

function sys() { const s = build(); arrive(s, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return s; }

test("an open card's newest message from someone else is a candidate; quiet cards and the owner's own mail are not", () => {
  const s = sys(), now = s.clock.nowMs();
  const got = backfillCandidates(s, new Set(), now, 10);
  assert.ok(got.length >= 1, "the fixture has an open card");
  for (const e of got) {
    assert.notEqual(attentionOf(s, s.store.get(s.correlator.situationOf(e.id)!)), "quiet");
    assert.equal(s.graph.isSelf(e.meta.author), false);
  }
});

test("already read, too old, or a zero bound: nothing", () => {
  const s = sys(), now = s.clock.nowMs();
  const first = backfillCandidates(s, new Set(), now, 10);
  assert.equal(backfillCandidates(s, new Set(first.map((e) => e.id)), now, 10).length, 0, "read in this run");
  s.brief = new Map(first.map((e) => [e.id, { tier: "x", kindOfThing: "x", stakes: "x", timelyKind: "none", timelyMoment: null }]));
  assert.equal(backfillCandidates(s, new Set(), now, 10).length, 0, "already has a stored reading");
  s.brief = undefined;
  const later = now + 15 * 86_400_000;
  for (const e of backfillCandidates(s, new Set(), later, 10)) {
    assert.equal(attentionOf(s, s.store.get(s.correlator.situationOf(e.id)!)), "needs_you", "past 14 days only the Needs you backlog is left");
  }
  assert.equal(backfillCandidates(s, new Set(), now, 0).length, 0);
  assert.ok(backfillCandidates(s, new Set(), now, 1).length <= 1);
});

test("the Needs you backlog comes first, oldest first, and needs no 14-day window", () => {
  const s = sys(), now = s.clock.nowMs();
  const got = backfillCandidates(s, new Set(), now, 50);
  const lv = (e: { id: string }) => attentionOf(s, s.store.get(s.correlator.situationOf(e.id)!));
  const firstOther = got.findIndex((e) => lv(e) !== "needs_you");
  if (firstOther > -1) assert.ok(got.slice(firstOther).every((e) => lv(e) !== "needs_you"), "no Needs you card after another kind");
  const needs = got.filter((e) => lv(e) === "needs_you");
  for (let i = 1; i < needs.length; i++) assert.ok(needs[i - 1]!.occurredAt <= needs[i]!.occurredAt, "oldest first");
  const far = backfillCandidates(s, new Set(), now + 400 * 86_400_000, 50);
  assert.equal(far.length, needs.length, "a year later the backlog is still offered, and nothing else");
});
