/**
 * Brief shadow wiring (phase 1): who gets it, what is stored, and that it can never disturb ingest.
 * No network and no database: the reader is scripted and the store is the in-memory one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { briefShadowFor, briefShadowOn } from "../../../apps/web/server/vnext/briefShadow.ts";
import { BriefReadingSchema } from "../../../apps/web/server/vnext/briefReading.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const owner = { tenantId: "t1", userId: "u1" };
// The key rules below are the Anthropic-API provider's; Bedrock (the default since XAV-102) needs no key.
const on = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_BRIEF_SHADOW: "on", XAVIOUR_VNEXT_BRIEF_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k" };

test("the shadow is on only for the pilot owner, with its own switch and a key present", async () => {
  assert.equal(briefShadowOn(owner, on), true);
  assert.equal(briefShadowOn({ tenantId: "t1", userId: "someone-else" }, on), false);
  assert.equal(briefShadowOn(owner, { ...on, XAVIOUR_VNEXT_BRIEF_SHADOW: "true" }), false);
  assert.equal(briefShadowOn(owner, { ...on, XAVIOUR_VNEXT_BRIEF_SHADOW: undefined }), false);
  assert.equal(briefShadowOn(owner, { ...on, ANTHROPIC_API_KEY: undefined }), false);
  assert.equal(briefShadowOn(owner, { ...on, XAVIOUR_VNEXT_RECONCILE_USER: undefined }), false);
  // In production the task definition names the secret; the key itself is never in the environment.
  assert.equal(briefShadowOn(owner, { ...on, ANTHROPIC_API_KEY: undefined, XAVIOUR_ANTHROPIC_SECRET_ID: "example/anthropic-key" }), true);
  assert.equal(await briefShadowFor({ tenantId: "t1", userId: "someone-else" }, 0, on), undefined);
  // Bedrock, the default provider: on without any key, and still only for the Brief's users and the exact switch.
  const bedrock = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_BRIEF_SHADOW: "on" };
  assert.equal(briefShadowOn(owner, bedrock), true);
  assert.equal(briefShadowOn(owner, { ...bedrock, XAVIOUR_VNEXT_BRIEF_PROVIDER: "something-else" }), true);   // unknown value = the default
  assert.equal(briefShadowOn({ tenantId: "t1", userId: "someone-else" }, bedrock), false);
  assert.equal(briefShadowOn(owner, { ...bedrock, XAVIOUR_VNEXT_BRIEF_SHADOW: "true" }), false);
});

test("when the day's budget is already used, the shadow reads nothing", async () => {
  const read = await briefShadowFor(owner, 5, { ...on, XAVIOUR_VNEXT_MODEL_DAILY_USD: "1" });
  assert.equal(await read!({ receivedOn: "2026-11-16", subject: "s", text: "t" }), null);
});

test("migration 0024 allows exactly the schema's closed lists and has no free-text or JSON column", () => {
  const sql = readFileSync(path.resolve(here, "..", "..", "..", "apps", "web", "db", "migrations", "0024_vnext_brief_readings.sql"), "utf8");
  const shape = BriefReadingSchema.shape as unknown as Record<string, { options?: string[] }>;
  const column: Record<string, string> = { tier: "tier", confidence: "confidence", kind_of_thing: "kind_of_thing", consequence_if_ignored: "consequence", action: "action", closure_condition: "closure_condition", settles_earlier: "settles_earlier", timely_kind: "timely_kind", stakes: "stakes" };
  for (const [field, col] of Object.entries(column)) {
    const m = new RegExp(`\\n\\s+${col}\\s+TEXT NOT NULL CHECK \\(${col} IN \\(([^)]*)\\)`).exec(sql.replace(/\n\s{20,}/g, " "));
    assert.ok(m, `no closed list for ${col}`);
    assert.deepEqual([...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort(), [...shape[field].options!].sort(), col);
  }
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n"); // comments may name what is absent
  assert.doesNotMatch(statements, /JSONB|\bfact\b|\bevidence\b|body|excerpt/i);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.doesNotMatch(sql, /GRANT[^;]*DELETE/);
});

test("migration 0025 keeps rules to a domain and closed kinds, refuses personal mailboxes, and never deletes", () => {
  const sql = readFileSync(path.resolve(here, "..", "..", "..", "apps", "web", "db", "migrations", "0025_vnext_memory_rules.sql"), "utf8");
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").replace(/\n\s{20,}/g, " ");
  const kinds = /kind_of_thing\s+TEXT NOT NULL CHECK \(kind_of_thing IN \(([^)]*)\)/.exec(statements);
  assert.ok(kinds);
  const shape = BriefReadingSchema.shape as unknown as Record<string, { options?: string[] }>;
  assert.deepEqual([...kinds![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort(), ["any", ...shape.kind_of_thing.options!].sort());
  assert.match(statements, /sender_domain NOT IN \('gmail\.com'/);
  assert.match(statements, /FORCE ROW LEVEL SECURITY/);
  assert.doesNotMatch(statements, /GRANT[^;]*DELETE/);
  assert.match(statements, /GRANT UPDATE \(revoked_at\)/);
});

test("the store looks the rules table up before reading it, so a missing table cannot abort ingest's transaction", () => {
  const src = readFileSync(path.resolve(here, "..", "..", "src", "state", "pgStateStore.ts"), "utf8");
  const fn = src.slice(src.indexOf("async loadMemoryRules"), src.indexOf("async spentTodayUsd"));
  assert.ok(fn.indexOf("to_regclass('public.vnext_memory_rules')") > 0 && fn.indexOf("to_regclass") < fn.indexOf("FROM vnext_memory_rules"));
  assert.doesNotMatch(fn, /catch/);
});
