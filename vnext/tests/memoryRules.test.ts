/**
 * Memory rules (Brief wiring, phase 2): what a "Not relevant" rule may and may not do.
 * The cases come from the mailbox study: the bank the owner ignores, a lapsed subscription, and the alerts that must
 * get through regardless.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMemory, floorHolds, proposeRule, senderDomainOf, type MemoryRule } from "../src/brief/memoryRules.ts";

const rules: MemoryRule[] = [{ id: "r1", senderDomain: "example.com.mx", kind: "identity_or_verification" }, { id: "r2", senderDomain: "crunchyroll.com", kind: "any" }];
const read = (tier: string, kind: string, stakes = "ordinary", consequence = "service_or_access_loss") => ({ tier, kind_of_thing: kind, stakes, consequence_if_ignored: consequence });

test("the sender's domain is the organisation, across subdomains and two-part country suffixes", () => {
  assert.equal(senderDomainOf("no-reply@example.com.mx"), "example.com.mx");
  assert.equal(senderDomainOf("Ryanair <itinerary@service.ryanairemail.com>"), "ryanairemail.com");
  assert.equal(senderDomainOf("alerts@mail.accounts.google.com"), "google.com");
  assert.equal(senderDomainOf("news@bbc.co.uk"), "bbc.co.uk");
  assert.equal(senderDomainOf("not an address"), "");
});

test("a matching rule moves a shown item to worth knowing, never to noise, and says which rule did it", () => {
  assert.deepEqual(applyMemory(read("needs_owner", "identity_or_verification", "high"), "example.com.mx", rules), { tier: "worth_knowing", ruleId: "r1" });
  assert.deepEqual(applyMemory(read("check", "payment_or_invoice"), "crunchyroll.com", rules), { tier: "worth_knowing", ruleId: "r2" });
});

test("a rule is narrow: another kind from the same sender, or another sender, is untouched", () => {
  assert.deepEqual(applyMemory(read("needs_owner", "payment_or_invoice", "high"), "example.com.mx", rules), { tier: "needs_owner" });
  assert.deepEqual(applyMemory(read("needs_owner", "identity_or_verification"), "another-bank.com", rules), { tier: "needs_owner" });
  assert.deepEqual(applyMemory(read("needs_owner", "identity_or_verification"), "", rules), { tier: "needs_owner" });
});

test("a rule never raises anything and never touches what was not going to be shown", () => {
  for (const tier of ["worth_knowing", "timely_only", "own_note", "noise"]) assert.deepEqual(applyMemory(read(tier, "identity_or_verification"), "example.com.mx", rules), { tier });
});

test("the floor: a high-stakes security alert is shown even when a rule matches, and the hold is recorded", () => {
  const any: MemoryRule[] = [{ id: "r9", senderDomain: "example.com.mx", kind: "any" }];
  assert.equal(floorHolds(read("needs_owner", "security_alert", "high")), true);
  assert.deepEqual(applyMemory(read("needs_owner", "security_alert", "high"), "example.com.mx", any), { tier: "needs_owner", ruleId: "r9", heldByFloor: true });
  assert.deepEqual(applyMemory(read("check", "security_alert", "high"), "example.com.mx", any), { tier: "check", ruleId: "r9", heldByFloor: true });
  // An ordinary-stakes security notice (a routine sign-in confirmation) is not protected.
  assert.deepEqual(applyMemory(read("needs_owner", "security_alert", "ordinary"), "example.com.mx", any), { tier: "worth_knowing", ruleId: "r9" });
});

test("the floor also holds a high-stakes item whose stated consequence is financial or legal, whatever its kind", () => {
  const any: MemoryRule[] = [{ id: "r9", senderDomain: "taxoffice.example", kind: "any" }];
  assert.deepEqual(applyMemory(read("needs_owner", "statement_or_document", "high", "financial_or_legal"), "taxoffice.example", any), { tier: "needs_owner", ruleId: "r9", heldByFloor: true });
  // The bank stream the owner ignores (high stakes, loss of access) is NOT protected: that is what rules are for.
  assert.deepEqual(applyMemory(read("needs_owner", "identity_or_verification", "high", "service_or_access_loss"), "taxoffice.example", any), { tier: "worth_knowing", ruleId: "r9" });
  // A financial consequence at ordinary stakes is not protected either.
  assert.deepEqual(applyMemory(read("needs_owner", "payment_or_invoice", "ordinary", "financial_or_legal"), "taxoffice.example", any), { tier: "worth_knowing", ruleId: "r9" });
  assert.equal(proposeRule(read("needs_owner", "statement_or_document", "high", "financial_or_legal"), "taxoffice.example"), null);
});

test("what Not relevant may offer: sender plus kind; nothing for a protected item, a personal mailbox or no sender", () => {
  assert.deepEqual(proposeRule(read("needs_owner", "identity_or_verification", "high"), "example.com.mx"), { senderDomain: "example.com.mx", kind: "identity_or_verification" });
  assert.equal(proposeRule(read("needs_owner", "security_alert", "high"), "example.com.mx"), null);
  assert.equal(proposeRule(read("needs_owner", "message_from_a_person"), "gmail.com"), null);
  assert.equal(proposeRule(read("needs_owner", "payment_or_invoice"), ""), null);
});
