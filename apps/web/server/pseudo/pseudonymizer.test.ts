/**
 * Pseudonymizer regression tests (XAV-9, 2026-08-19): names in greetings and
 * sign-offs are scrubbed even when the sender header is an organisation, the
 * user's own sign-off never reaches the model, and every token re-identifies.
 * Run: pnpm test:pseudo
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pseudonymizer } from "./pseudonymizer";

test("known person: full name, first name and email all become the same token", () => {
  const p = new Pseudonymizer();
  const t = p.tokenFor({ name: "Amy Byrne", email: "amy@harrowby.example" });
  const out = p.scrubText("Hi Amy, Amy Byrne here (amy@harrowby.example).");
  assert.equal(out, `Hi ${t}, ${t} here (${t}).`);
  assert.equal(p.reidentify(out), "Hi Amy, Amy Byrne here (Amy Byrne)."); // greeting → first name (XAV-11)
});

test("organisational sender: the user's sign-off name and the counterpart's first name are scrubbed", () => {
  const p = new Pseudonymizer();
  p.tokenFor({ name: "KOBU Energy", email: "support@kobu.example" }); // header carries no human name
  const body = "Hi Alexander,\n\nYour payment has been processed.\n\nKind regards,\nOlivia\nCustomer Care";
  const out = p.scrubText(body);
  assert.doesNotMatch(out, /Alexander|Olivia/);
  assert.match(out, /^Hi PERSON_\d+,/);
  assert.match(out, /Kind regards,\nPERSON_\d+\n/);
  // Names are reversible: re-identification restores exactly what was scrubbed.
  assert.equal(p.reidentify(out), body);
  // And later mentions of the same name are scrubbed consistently (same token).
  const later = p.scrubText("Alexander asked Olivia twice.");
  const tokens = later.match(/PERSON_\d+/g) ?? [];
  assert.equal(tokens.length, 2);
  assert.equal(p.reidentify(later), "Alexander asked Olivia twice.");
});

test("sign-off discovered in MY sent mail scrubs my name in later inbound bodies", () => {
  const p = new Pseudonymizer();
  p.scrubText("Thanks for this, will do.\n\nThanks,\nAlexander");
  const out = p.scrubText("Hello Alexander, we received your request.");
  assert.doesNotMatch(out, /Alexander/);
  assert.equal(p.reidentify(out), "Hello Alexander, we received your request.");
});

test("a discovered first name reuses the token of a known person with that name", () => {
  const p = new Pseudonymizer();
  const t = p.tokenFor({ name: "Tom Marlowe", email: "tom@example.com" });
  const out = p.scrubText("Thanks, appreciated.\n\nBest,\nTom");
  assert.match(out, new RegExp(`Best,\\n${t}$`));
});

test("generic greetings and sign-offs are not treated as names; the verb 'will' survives a sign-off 'Will'", () => {
  const p = new Pseudonymizer();
  const out = p.scrubText("Hi Team,\nDear Customer,\nHello there,\n\nThanks,\nThe Harrowby Team\nRegards,\nWill\nWe will revert.");
  assert.doesNotMatch(out, /PERSON_\d+,/);
  assert.match(out, /Regards,\nPERSON_\d+\nWe will revert\./);
});

test("reidentify replaces whole tokens only (PERSON_1 vs PERSON_10)", () => {
  const p = new Pseudonymizer();
  for (let i = 1; i <= 10; i++) p.tokenFor({ name: `Person Number${i}`, email: `p${i}@x.ie` });
  assert.equal(p.reidentify("PERSON_10 and PERSON_1"), "Person Number10 and Person Number1");
});

test("phones, postcodes, stray emails and digit runs still mask", () => {
  const p = new Pseudonymizer();
  const out = p.scrubText("Call +353 800 555 012, Eircode A65 F4E2, cc ops@x.ie, ref 123456, on 2026-08-19.");
  assert.equal(out, "Call [PHONE], Eircode [POSTCODE], cc [EMAIL], ref [NUM], on [NUM]-08-19.");
});

test("my sign-off forms (Alexander / Alex Hartley / Alexander Hartley) all merge into the self token; address-only senders get a readable name", () => {
  const p = new Pseudonymizer();
  p.setSelf("me@x.ie");
  const me = p.tokenFor({ name: "Alex Hartley", email: "me@x.ie" }); // Gmail display name
  assert.equal(p.scrubText("Kind regards,\nAlexander"), `Kind regards,\n${me}`);
  assert.equal(p.scrubText("Kind regards,\nAlexander Hartley"), `Kind regards,\n${me}`);
  const out = p.scrubText("Thanks for the update.\n\nBest regards,\nAlex Hartley");
  assert.equal(out, `Thanks for the update.\n\nBest regards,\n${me}`);
  assert.equal(p.reidentify(out), "Thanks for the update.\n\nBest regards,\nAlexander"); // sign-off → most frequent form (tie → first seen)
  // A different person's nickname does NOT merge into them by prefix (only exact parts) — "Alex" stays its own token next to "Alexandra Doyle".
  const q = new Pseudonymizer();
  const alexandra = q.tokenFor({ name: "Alexandra Doyle", email: "alexandra@y.ie" });
  assert.notEqual(q.scrubText("Cheers,\nAlex").split("\n")[1], alexandra);
  const t = p.tokenFor({ name: "steven.larkin@harrowby.example", email: "steven.larkin@harrowby.example" });
  assert.equal(p.reidentify(`thank ${t}`), "thank Steven Larkin");
});

test("lower-case words after a sign-off phrase are not learned as names (they would shadow the real capitalised form)", () => {
  const p = new Pseudonymizer();
  p.setSelf("me@x.ie"); const me = p.tokenFor({ name: "Alex Hartley", email: "me@x.ie" });
  p.scrubText("thanks,\nalexander hartley"); // e.g. a hastily typed note
  assert.equal(p.scrubText("Kind regards,\nAlexander Hartley"), `Kind regards,\n${me}`);
});

test("XAV-11: re-identify uses the first name in greetings and the most frequent sign-off form for me", () => {
  const p = new Pseudonymizer();
  p.setSelf("me@x.ie"); const me = p.tokenFor({ name: "Alex Hartley", email: "me@x.ie" });
  const steven = p.tokenFor({ name: "steven.larkin@harrowby.example", email: "steven.larkin@harrowby.example" });
  p.scrubText("Kind regards,\nAlexander"); p.scrubText("Thanks,\nAlexander"); p.scrubText("Best regards,\nAlexander Hartley");
  assert.equal(p.reidentify(`Dear ${steven},\n\nSure.\n\nBest regards,\n\n${me}`), "Dear Steven,\n\nSure.\n\nBest regards,\n\nAlexander");
  assert.equal(p.reidentify(`I spoke to ${steven} and ${me}.`), "I spoke to Steven Larkin and Alex Hartley.");
});

test("role words and acronyms after a greeting are not names; 'Best wishes' sign-off re-identifies to my preferred form", () => {
  const p = new Pseudonymizer();
  p.setSelf("me@x.ie"); const me = p.tokenFor({ name: "Alex Hartley", email: "me@x.ie" });
  assert.equal(p.scrubText("Dear Volunteer,\nDear NWVC,\nHi Member,"), "Dear Volunteer,\nDear NWVC,\nHi Member,");
  p.scrubText("Kind regards,\nAlexander"); p.scrubText("Thanks,\nAlexander");
  assert.equal(p.reidentify(`Best wishes,\n\n${me}`), "Best wishes,\n\nAlexander");
});
