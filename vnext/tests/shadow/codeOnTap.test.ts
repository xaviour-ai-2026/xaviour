/**
 * Code on tap (approved design CODE-ON-TAP.md): who may read, which message is read, strict extraction, the read cap,
 * and that the code never reaches the log. Gmail is scripted; no network, no database.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { codeOnTap, extractCode, resetCodeReads } from "../../../apps/web/server/vnext/codeOnTap.ts";
import { arrive, build, OBJECTS, SELF } from "../fixture.ts";

test("extraction: exactly one code next to a code word, or nothing", () => {
  assert.equal(extractCode("Your verification code is 482913. It expires in 10 minutes."), "482913");
  assert.equal(extractCode("Use this code to sign in:\n\n482 913\n"), "482913");
  assert.equal(extractCode("Your one-time passcode: K7Q2XP"), "K7Q2XP");
  assert.equal(extractCode("Hello,\nThanks for your order 55512345."), null, "no code word");
  assert.equal(extractCode("Your code is 482913 or try 991177"), null, "two candidates: never guess");
  assert.equal(extractCode(""), null);
});

const user = { tenantId: "t1", userId: "u1" } as never;
const on = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_BRIEF_ISLAND: "on" };
function loadedWith(tier: string) {
  const sys = build();
  const auth = "no-reply@accounts.example";
  sys.graph.add(auth, "org", [auth], "automated", "deterministic");
  arrive(sys, [{ ...OBJECTS.m1!, objectId: "code1", containerId: "thc1", author: auth, participants: [auth, SELF], title: "Your verification code", body: "unused", occurredAt: "2026-10-01T09:00:00.000Z" }]);
  const ev = sys.log.byObject("code1")!;
  sys.brief = new Map([[ev.id, { tier, kindOfThing: "identity_or_verification", stakes: "ordinary", timelyKind: "sign_in_code", timelyMoment: null }]]);
  sys.island = true;
  for (const a of sys.accounts) sys.leases.renew(a.accountId, a.source);
  return { loaded: { sys } as never, sitId: sys.correlator.situationOf(ev.id)!, objectId: ev.providerRef.objectId };
}
const gmail = (bodyText: string, seen: string[] = []) => (async (_u: unknown, _a: string, messageId: string) => { seen.push(messageId); return { email: "owner@example.com", message: { subject: "Your verification code", bodyText } as never }; }) as never;

test("the pilot owner gets the code of the live item, read from the message the server chose", async () => {
  resetCodeReads();
  const { loaded, sitId, objectId } = loadedWith("timely_only");
  const seen: string[] = [];
  const logs: string[] = []; const orig = console.log; console.log = (...x: unknown[]) => { logs.push(x.join(" ")); };
  try {
    const r = await codeOnTap(user, loaded, sitId, on, gmail("Your verification code is 482913.", seen));
    assert.equal(r.status, 200);
    assert.equal((r.body as { code: string }).code, "482913");
    assert.deepEqual(seen, [objectId]);
    assert.ok(logs.every((l) => !l.includes("482913")), "the code never reaches the log");
  } finally { console.log = orig; }
});

test("404 for anyone else, with the island off, for an unexpected code, or an unknown card", async () => {
  resetCodeReads();
  const { loaded, sitId } = loadedWith("timely_only");
  assert.equal((await codeOnTap({ tenantId: "t1", userId: "someone" } as never, loaded, sitId, on, gmail("code 482913"))).status, 404);
  assert.equal((await codeOnTap(user, loaded, sitId, { ...on, XAVIOUR_VNEXT_BRIEF_ISLAND: "off" }, gmail("code 482913"))).status, 404);
  assert.equal((await codeOnTap(user, loaded, "sit-999", on, gmail("code 482913"))).status, 404);
  const unexpected = loadedWith("worth_knowing");
  assert.equal((await codeOnTap(user, unexpected.loaded, unexpected.sitId, on, gmail("code 482913"))).status, 404);
});

test("after its 15 minutes the item is gone and so is the code", async () => {
  resetCodeReads();
  const { loaded, sitId } = loadedWith("timely_only");
  (loaded as { sys: ReturnType<typeof build> }).sys.clock.advance(16 * 60_000);
  assert.equal((await codeOnTap(user, loaded, sitId, on, gmail("code 482913"))).status, 404);
});

test("no clear code: an offer to open Gmail, never a guess; and at most three reads", async () => {
  resetCodeReads();
  const { loaded, sitId } = loadedWith("timely_only");
  const r = await codeOnTap(user, loaded, sitId, on, gmail("Your code is 111111 or 222222"));
  assert.deepEqual(Object.keys(r.body as object).sort(), ["gmailUrl", "open"]);
  await codeOnTap(user, loaded, sitId, on, gmail("code 482913"));
  await codeOnTap(user, loaded, sitId, on, gmail("code 482913"));
  assert.equal((await codeOnTap(user, loaded, sitId, on, gmail("code 482913"))).status, 429);
});
