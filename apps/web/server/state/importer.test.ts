/**
 * Importer safety tests: dry-run changes nothing, real import is idempotent,
 * non-local databases are refused, and the source JSON stays byte-identical.
 * Runs the actual scripts/import-cache-local.mjs against xaviour_local with
 * a throwaway tenant, from a temp working directory holding fixture JSON —
 * the real .xaviour-cache is never touched.
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";

const exec = promisify(execFile);
const SCRIPT = path.resolve("scripts/import-cache-local.mjs");
const TENANT = "t-import-test";
const USER = "u-import-test";

const admin = new Pool({
  connectionString: process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local",
  max: 2,
});

const workDir = path.join(tmpdir(), `xav-import-test-${process.pid}`);
const cacheDir = path.join(workDir, ".xaviour-cache");

const FIXTURES: Record<string, unknown> = {
  "decision-ledger.json": [
    { entryId: "archiveReference:m-imp-1", messageId: "m-imp-1", threadId: "t1", family: "x@y.com", subject: "Receipt", proposedAction: "archiveReference", signals: [], confidence: "high", recommendedAt: "2026-08-01T00:00:00.000Z" },
  ],
  "action-audit.json": [
    { auditId: "aud-imp-1", at: "2026-08-01T00:00:00.000Z", action: "archiveReference", requestedBy: "user", userConfirmed: true, requestedIds: ["m-imp-1"], executedIds: ["m-imp-1"], skippedIds: [], reversible: true },
  ],
  "preferences.json": [
    { ruleId: "rule-imp-1", target: { kind: "sender", value: "x@y.com" }, verdict: "reference", reason: "r", origin: "o", source: "s", createdAt: "2026-08-01T00:00:00.000Z" },
  ],
  "actionable-states.json": {
    "fam|k": { familyKey: "fam|k", state: "resolved", changedAt: "2026-08-01T00:00:00.000Z", history: [] },
  },
};

async function wipe(): Promise<void> {
  for (const t of ["decisions", "action_audit", "learned_rules", "actionable_states"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [TENANT]);
  }
  await admin.query(`DELETE FROM users WHERE tenant_id = $1`, [TENANT]);
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [TENANT]);
}

const hashes = new Map<string, string>();

before(async () => {
  mkdirSync(cacheDir, { recursive: true });
  for (const [f, data] of Object.entries(FIXTURES)) {
    const body = JSON.stringify(data, null, 2);
    writeFileSync(path.join(cacheDir, f), body);
    hashes.set(f, createHash("sha256").update(body).digest("hex"));
  }
  await wipe();
});

after(async () => {
  await wipe();
  await admin.end();
  rmSync(workDir, { recursive: true, force: true });
});

const run = (extra: string[], env: Record<string, string> = {}) =>
  exec("node", [SCRIPT, "--tenant", TENANT, "--user", USER, ...extra], {
    cwd: workDir,
    env: { ...process.env, ...env },
  });

const rowCount = async () =>
  (await admin.query(`SELECT count(*)::int AS n FROM decisions WHERE tenant_id = $1`, [TENANT])).rows[0].n as number;

describe("cache importer", () => {
  it("dry-run reports counts but commits nothing", async () => {
    const { stdout } = await run(["--dry-run"]);
    assert.match(stdout, /DRY RUN/);
    assert.match(stdout, /decisions: 1/);
    assert.equal(await rowCount(), 0);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM tenants WHERE id=$1`, [TENANT])).rows[0].n, 0);
  });

  it("real import is idempotent (run twice, same rows)", async () => {
    await run([]);
    assert.equal(await rowCount(), 1);
    const first = await admin.query(`SELECT count(*)::int AS n FROM learned_rules WHERE tenant_id=$1`, [TENANT]);
    await run([]);
    assert.equal(await rowCount(), 1);
    const second = await admin.query(`SELECT count(*)::int AS n FROM learned_rules WHERE tenant_id=$1`, [TENANT]);
    assert.equal(first.rows[0].n, second.rows[0].n);
  });

  it("refuses any database that is not xaviour_local", async () => {
    await assert.rejects(
      run([], { XAVIOUR_LOCAL_DATABASE_URL: "postgres://localhost:5432/xaviour_dev" }),
      (e: { stderr?: string }) => /REFUSED/.test(e.stderr ?? ""),
    );
    await assert.rejects(
      run([], { XAVIOUR_LOCAL_DATABASE_URL: "postgres://localhost:5432/xaviour_prod" }),
      (e: { stderr?: string }) => /REFUSED/.test(e.stderr ?? ""),
    );
  });

  it("output contains counts only — no subjects, senders, or record contents", async () => {
    const { stdout } = await run(["--dry-run"]);
    assert.ok(!stdout.includes("Receipt"));
    assert.ok(!stdout.includes("x@y.com"));
  });

  it("source JSON remains byte-for-byte unchanged after all runs", () => {
    for (const [f, expected] of hashes) {
      const now = createHash("sha256").update(readFileSync(path.join(cacheDir, f))).digest("hex");
      assert.equal(now, expected, `${f} was modified by the importer`);
    }
  });
});
