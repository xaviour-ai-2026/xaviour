/**
 * Brief page People and Waiting (owner's asks, 16 Nov 2026): each person's conversations and reference, the
 * template-only follow-up draft request, and subjects with HTML entities decoded. Pure over the fixture system.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { followUpOf, withThreads } from "../../../apps/web/server/vnext/briefPeople.ts";
import { decodeEntities, maskTitle, projectCanvas } from "../../src/clientProjection.ts";
import { arrive, build, IKER, MARTA, OBJECTS, SCENARIO, SESSION } from "../fixture.ts";

const setup = () => { const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return sys; };

test("People rows get the conversations Xaviour holds with that person, open first, and a reference when known", () => {
  const sys = setup();
  const rows = withThreads(sys, [{ address: MARTA, replies: 4, usualHours: 6 }, { address: IKER.toUpperCase(), replies: 2, usualHours: null }, { address: "nobody@else.example", replies: 3, usualHours: 1 }]);
  assert.ok(rows[0]!.threads.length > 0, "Marta wrote in the fixture");
  assert.ok(rows[0]!.threads.every((t, i, a) => i === 0 || Number(a[i - 1]!.open) >= Number(t.open)), "open first");
  assert.match(rows[1]!.ref ?? "", /^[0-9a-f]{16}$/, "a seeded person has an opaque reference, whatever the case of the address");
  assert.deepEqual(rows[2]!.threads, [], "a stranger has no conversation");
  assert.equal(rows[2]!.ref, null);
  assert.ok(rows.flatMap((r) => r.threads).every((t) => !/@/.test(t.title)), "titles are masked like every card title");
});

test("Draft follow-up: only for a Waiting card on a known person; a fixed template, never a model's words", () => {
  const sys = setup();
  const cards = projectCanvas(sys, SESSION).situations;
  const notWaiting = cards.find((c) => !c.waiting?.ref);
  if (notWaiting) assert.deepEqual(followUpOf(sys, notWaiting.situationId), { ok: false, reason: "NOT_WAITING_ON_A_PERSON" });
  assert.deepEqual(followUpOf(sys, "sit-999999"), { ok: false, reason: "NOT_FOUND" });
  const waiting = cards.find((c) => c.waiting?.ref);
  if (waiting) {
    const f = followUpOf(sys, waiting.situationId);
    assert.ok(f.ok);
    if (f.ok) {
      assert.deepEqual(f.request.recipients, [{ ref: waiting.waiting!.ref }]);
      assert.match(f.request.subject, /^Re: /);
      assert.match(f.request.body, /^Hi.*\n\nJust following up on my earlier message\. Is there any news on this\?\n\nThanks$/s);
    }
  }
});

test("subjects: HTML entities are decoded before masking, and a malformed one is left as it is", () => {
  assert.equal(decodeEntities("Your&nbsp;plan &amp; invoice &#8217;26 &#x2014; done"), "Your plan & invoice ’26 — done");
  assert.equal(decodeEntities("&bogus; &#0; &#xD800;"), "&bogus; &#0; &#xD800;");
  assert.equal(maskTitle("Renewal&nbsp;for&nbsp;sam@syncorp.example"), "Renewal for [address]");
});
