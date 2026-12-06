/**
 * Release 108 (18 Nov 2026): Reply from the email reader answers in the email's own thread, never as a new message.
 *   - briefStory.replyState says, per card, whether its newest message from someone else can be replied to:
 *     a person's address ("ok"), an automated sender ("no_reply_address"), or nobody has written ("no_message").
 *   - The card's email (source/latest, read outside the lock) carries that answer as `reply`, so the page can say
 *     "Can't reply by email" on the button instead of opening a composer that cannot work. Any other handle does not.
 * Every name and address is invented; Gmail is scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { outsideLock } from "../../../apps/web/server/vnext/briefOutside.ts";
import { replyState, replyTarget } from "../../../apps/web/server/vnext/briefStory.ts";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam" } as never;
function world() {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const add = (id: string, author: string, title: string) => { sys.graph.add(author, "org", [author], "automated", "deterministic"); arrive(sys, [{ ...OBJECTS.m1!, objectId: id, containerId: `th-${id}`, author, participants: [author], title, body: "unused", occurredAt: "2026-11-10T09:00:00Z" }]); return sys.correlator.situationOf(sys.log.byObject(id)!.id)!; };
  return { sys, add };
}

test("replyState: a person can be answered, a no-reply sender cannot, an unknown card has nothing to answer", () => {
  const { sys, add } = world();
  const person = add("inv", "maya.chen@stripe.example", "Interview invitation");
  const robot = add("ry", "no-reply@service.ryanairemail.example", "Reminder: your balance is due");
  const alerts = add("al", "notifications@bank.example", "A new statement");
  assert.equal(replyState(sys, person), "ok");
  assert.equal(replyState(sys, robot), "no_reply_address");
  assert.equal(replyState(sys, alerts), "no_reply_address");
  assert.equal(replyState(sys, "sit-999999"), "no_message");
  // It never disagrees with the target the draft is bound to: "ok" exactly when there is one.
  for (const id of [person, robot, alerts]) assert.equal(replyState(sys, id) === "ok", replyTarget(sys, id) !== null);
});

test("the card's email carries `reply`; a named event's source does not; a failed Gmail read is passed through", async () => {
  const { sys, add } = world(), loaded = { sys, session: sys.session } as never;
  const person = add("inv", "maya.chen@stripe.example", "Interview invitation");
  const robot = add("ry", "no-reply@service.ryanairemail.example", "Reminder: your balance is due");
  let fail = false;
  const deps = { load: async () => loaded, readSource: async (_u: unknown, ref: { handle: string }) => (fail ? { status: 404, body: { error: "not_found" } } : { status: 200, body: { handle: ref.handle, subject: "s" } }) };
  const get = (id: string, handle = "latest") => outsideLock(USER, "GET", new URL(`http://x/api/vnext/situations/${id}/source/${handle}`), undefined, deps as never, true);
  assert.equal(((await get(person))!.body as { reply?: string }).reply, "ok");
  const r = (await get(robot))!;
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body as object).sort(), ["handle", "reply", "subject"]);
  assert.equal((r.body as { reply?: string }).reply, "no_reply_address");
  const ev = sys.correlator.eventsOf(person).find((e) => e.source === "gmail")!;
  assert.equal("reply" in ((await get(person, `ev:${ev.id}`))!.body as object), false, "only the card's own email says it");
  fail = true;
  assert.deepEqual(await get(person), { status: 404, body: { error: "not_found" } });
});
