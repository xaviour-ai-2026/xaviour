/**
 * `shadow` command for Phase 3A. Run with the loader hooks:
 *   node --import ./vnext/tools/register.ts vnext/src/shadow/cli.ts <command> [options]
 * Commands:
 *   once --fixtures                 one pull against recorded synthetic responses, in-memory store, stub readings
 *   once [--account <uuid>] [--max-bodies N] [--max-evidence-bodies N] [--no-evidence] [--run-cap USD] [--dry-model]
 *                                   one bounded LIVE pull for every enrolled account (3A-1, 3A-C). Needs local Postgres,
 *                                   1Password (`op`) for the dev KEK and OAuth client, and AWS credentials for Bedrock.
 *                                   --dry-model: no model call; every human message is left "not understood".
 *                                   The evidence pass (3A-C) reads bodies of shown Situations' machine notices; off with
 *                                   --no-evidence or --dry-model. --no-list: list nothing (no new mail), only re-read
 *                                   stored events; --reread-evidence: re-read bodies whose evidence has no model reading.
 *                                   The run stops before any Gmail call if the model probe fails.
 *   enroll --account <uuid> --tenant <id> --user <id> [--retention-days N]
 *   unenroll --account <uuid> --tenant <id> --user <id>   purges every vNext row of that account
 *   probe-models                    one minimal Bedrock call to see whether Haiku 4.5 is usable (records nothing)
 *   evaluate --account <uuid> --tenant <id> --user <id> [--dry-model] [--no-identities] [--assume-second-mailbox]
 *                                   replay the stored events through the current pipeline. Reads the database, writes
 *                                   nothing, makes no Gmail call.
 *   freeze --account <uuid> --tenant <id> --user <id> --verdicts-from <evaluate-output.json> --out <file>
 *                                   write the frozen evidence corpus (events metadata, readings, evidence, recorded header
 *                                   verdicts; no body) to a git-ignored file, owner-only. Reads the database, writes nothing to it.
 *   evaluate --corpus <file>        replay a frozen corpus: no database, no Gmail, no model.
 *   ab --corpus <file> --labels <file> [--cache <file>] [--offline]
 *                                   Phase 3A-VS offline A/B (current Xaviour vs compiled verified state) on a frozen
 *                                   corpus. The only external call is the reasoning model (recorded; --offline: replay
 *                                   recorded answers only). No database, no Gmail.
 *   evidence-scrub --account <uuid> --tenant <id> --user <id> [--write]
 *                                   one-off: the first evidence version stored salted hashes of references and amounts,
 *                                   which can be reversed. Turns hash equality into content-free relations between
 *                                   events and rewrites those rows without any hash. Dry run unless --write.
 *   identity list|confirm|revoke --account <uuid> [--address <address>]
 *                                   the user's explicitly confirmed addresses (vnext/.local, git-ignored). Local file
 *                                   only: no mailbox is connected and no database is written.
 * There is no loop command: 3A-2 is a separate approval.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { GmailAdapter, type MessageMetadata } from "../connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../connectors/gmailTransport.ts";
import { StubModel } from "../stubModel.ts";
import { ShadowDb } from "./db.ts";
import { IdentityStore } from "./identityStore.ts";
import { MemoryShadowStore } from "./memoryStore.ts";
import { classifyMetadata } from "./prefilter.ts";
import { runOnce, type Reader, type Report } from "./runner.ts";
import { ShadowStore } from "./store.ts";

const args = process.argv.slice(2);
const command = args[0] ?? "help";
const opt = (name: string): string | undefined => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const flag = (name: string): boolean => args.includes(`--${name}`);

function printReport(r: Report): void {
  console.log(JSON.stringify(r, null, 2));
  const e = r.evidence;
  console.log(`\nevidence: ${e.read}/${e.selected} bodies read (${e.skippedByCap} over cap, ${e.fetchFailed} unreadable) · model ${e.modelOk} ok, ${e.modelNoReading} no reading · ${e.claims} claims, ${e.confirmed} confirmed, readers agreed ${e.agreed} / disagreed ${e.disagreed} · ${e.changed.length} Situation(s) changed level`);
  console.log(`\n${r.outcome} · ${r.requests.count} GET (${r.requests.quotaUnits} quota units, ${r.requests.retries} retries) · cursor ${r.cursor.before.historyId ?? "none"} -> ${r.cursor.after.historyId ?? "none"} · lease ${r.lease.live ? "live" : "not live"} · events ${r.events.accepted} accepted / ${r.events.duplicates} dup / ${r.events.deleted} deleted · readings ${r.readings.ok} ok, ${r.readings.possibleAsk} possible-ask, ${r.readings.unsafe} not understood · model ${r.model.calls} calls, $${r.model.costUsd.toFixed(4)} · canvas ${r.canvas.status} (${r.canvas.needsYou} need you) · audit labels>160=${r.storedDataAudit.labelsOver160} secrets=${r.storedDataAudit.secretPatternHits} bodies=${r.storedDataAudit.bodyLikeStrings} recipientsInLogs=${r.storedDataAudit.recipientsInLogs}`);
}

async function fixturesRun(): Promise<void> {
  // Synthetic mailbox, scripted responses, stub readings, memory store: proves the whole cycle with no network.
  const fx = await import("../../tests/gmailFixtures.ts");
  const script = { "/profile": [{ status: 200, body: { emailAddress: fx.SELF, historyId: "5000" } }], [fx.listPath()]: [{ status: 200, body: { messages: fx.MAILBOX.map((m) => ({ id: m.id })) } }], ...fx.metadataScript(fx.MAILBOX) } as Record<string, { status: number; body?: unknown }[]>;
  for (const m of fx.MAILBOX) script[fx.fullPath(m.id)] = [{ status: 200, body: fx.gmailMessage(m, "full") }];
  const fetch = new fx.ScriptedFetch(script);
  const requestLog: RequestLogEntry[] = [];
  const transport = new HttpGmailReadTransport({ token: async () => "tok-synthetic", fetchImpl: fetch.fetch, log: requestLog, sleep: async () => {} });
  const adapter = new GmailAdapter(transport, { tenantId: "t-syn", userId: "u-sam", accountId: "acc-syn", selfEmail: fx.SELF, classify: classifyMetadata as (m: MessageMetadata) => string });
  const stub = new StubModel();
  const read: Reader = async (text, tokens) => ({ out: stub.extract(text, tokens) });
  const store = new MemoryShadowStore();
  // Evidence in fixtures mode: no model reading, so every claim is the deterministic reader's alone (CANDIDATE).
  const readEvidence = async () => ({ out: null });
  const report = await runOnce({ session: { tenantId: "t-syn", userId: "u-sam" }, accountId: "acc-syn", selfEmail: fx.SELF, adapter, requestLog, store, read, readEvidence });
  printReport(report);
}

async function liveRun(): Promise<void> {
  const db = new ShadowDb();
  try {
    const enrolled = (await db.enrolled()).filter((e) => !opt("account") || e.googleAccountId === opt("account"));
    if (!enrolled.length) { console.log("No enrolled account. Nothing runs. (shadow enroll --account <uuid> --tenant <id> --user <id>)"); return; }
    // Read-only imports of the application's account plumbing: vault record, token broker, access token.
    const { getVault } = await import("../../../apps/web/server/vault/index.ts");
    const { contextFor, getBroker } = await import("../../../apps/web/server/google/accountContext.ts");
    const vault = await getVault();
    const broker = await getBroker();
    let backend: import("./bedrockBackend.ts").BedrockBackend | null = null;
    if (!flag("dry-model")) {
      const { BedrockBackend } = await import("./bedrockBackend.ts");
      backend = new BedrockBackend();
      const probe = await backend.probe();
      console.log(`model probe: ${JSON.stringify(probe)}`);
      // Pre-flight: a body read without a working model is a read wasted (Phase 3A-C lesson: the AWS sign-in had
      // expired and every reading failed). Stop here, before any Gmail call.
      // A 403 on Haiku is the documented fallback (Sonnet serves both classes); then Sonnet itself must answer.
      if (!probe.smallModelAvailable) {
        const sonnet = await backend.complete({ modelClass: "strong", purpose: "probe", system: "Reply with the single word OK.", user: "OK?", maxOutputTokens: 5 }).then(() => true, () => false);
        if (!sonnet || !/access_denied/.test(probe.detail)) throw new Error(`model not usable (${probe.detail}); nothing was read from Gmail. Refresh the AWS sign-in, or run with --dry-model.`);
      }
    }
    for (const e of enrolled) {
      const user = { tenantId: e.tenantId, userId: e.userId, sessionId: "vnext-shadow" };
      const rec = await vault.requireOwnedAccount(user, e.googleAccountId);
      const ctx = contextFor(rec, broker);
      ctx.requireCapability("gmail");
      const requestLog: RequestLogEntry[] = [];
      const transport = new HttpGmailReadTransport({ token: () => ctx.accessToken(), log: requestLog });
      const adapter = new GmailAdapter(transport, { tenantId: e.tenantId, userId: e.userId, accountId: e.googleAccountId, selfEmail: rec.email, classify: classifyMetadata as (m: MessageMetadata) => string });
      const { ModelBudget, extractWithModel } = await import("./modelRouter.ts");
      const spent = await db.withTenant(e.tenantId, e.userId, (c) => new ShadowStore(c, e.tenantId, e.googleAccountId).spentTodayUsd());
      const budget = new ModelBudget({ dailyCapUsd: 1, spentTodayUsd: spent, runCapUsd: Number(opt("run-cap") ?? 0.25) });
      const read: Reader = backend ? (text, tokens) => extractWithModel(backend!, budget, text, tokens) : async () => ({ out: { failed: "budget_exceeded" } });
      const { adjudicateNotice } = await import("./modelRouter.ts");
      const adjudicate = backend ? (subject: string, org: string) => adjudicateNotice(backend!, budget, subject, org) : undefined;
      const { readEvidenceWithModel } = await import("./evidenceModel.ts");
      const readEvidence = backend && !flag("no-evidence") ? (subject: string, text: string, selfToken: string) => readEvidenceWithModel(backend!, budget, subject, text, selfToken) : undefined;
      const selfIdentities = loadSelfIdentities(e.googleAccountId);
      // One tenant transaction around the whole pull (single local user, bounded work).
      const report = await db.withTenant(e.tenantId, e.userId, (c) => runOnce({ session: { tenantId: e.tenantId, userId: e.userId }, accountId: e.googleAccountId, selfEmail: rec.email, adapter, requestLog, store: new ShadowStore(c, e.tenantId, e.googleAccountId), read, adjudicate, readEvidence, selfIdentities, maxBodiesPerPull: Number(opt("max-bodies") ?? 40), maxEvidenceBodies: Number(opt("max-evidence-bodies") ?? 40), listMail: !flag("no-list"), rereadEvidenceWithoutModel: flag("reread-evidence") }));
      console.log(`budget: ${JSON.stringify(budget.snapshot())}`);
      printReport(report);
    }
  } finally { await db.end(); }
}

/** Confirmed further addresses of the user for this account, from the vNext-local identity store. */
function loadSelfIdentities(accountId: string): string[] { return new IdentityStore().addresses(accountId); }

/**
 * One-off scrub of the first evidence version (Phase 3A-C review, round 1). Its rows carried `refs`: salted hashes of
 * invoice/case references and amounts, reversible by enumeration. Equal hashes mean equal values, so they are turned
 * into relations between events of the same sending organisation (same_reference, same_amount) and the hashes are
 * dropped. Every claim of an event gets the same read stamp. Nothing else changes.
 * Proves its own invariants and prints them: database target, rows affected, semantic claims identical before and
 * after (every field except refs / readAt / relations / attempt), relations and hashes before and after, a fingerprint
 * of every vNext table. Dry run unless --write; with --write the rewrite and the re-check share ONE transaction, which
 * is rolled back if any check fails afterwards. No vault, OAuth, Gmail or model is loaded by this command.
 */
async function evidenceScrub(): Promise<void> {
  const account = opt("account"), tenant = opt("tenant"), user = opt("user");
  if (!account || !tenant || !user) throw new Error("--account, --tenant and --user are required");
  const { orgOfSubject, validEvidence } = await import("../evidence.ts");
  const db = new ShadowDb();
  const ADDED = new Set(["refs", "readAt", "relations", "attempt"]);
  const semantic = (d: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(d).filter(([k]) => !ADDED.has(k)).sort(([a], [b]) => a.localeCompare(b))));
  try {
    await db.withTenant(tenant, user, async (c) => {
      const target = (await c.query("SELECT current_database() AS db, coalesce(inet_server_addr()::text,'local socket') AS host, inet_server_port() AS port")).rows[0];
      if (target.db !== "xaviour_local") throw new Error(`refusing: database is ${target.db}, not xaviour_local`);
      // Fingerprint of every vNext table (rows visible to this tenant): count and a digest of the rows in a fixed order.
      const snapshot = async () => {
        const q = async (sql: string) => (await c.query(sql)).rows[0] as { n: number; md5: string | null };
        const t = (name: string, where = "true", order = "1") => q(`SELECT count(*)::int AS n, md5(string_agg(x::text, '|' ORDER BY ${order})) AS md5 FROM ${name} x WHERE ${where}`);
        return {
          vnext_events: await t("vnext_events", "true", "x.id"), vnext_items_readings: await t("vnext_items", "x.kind <> 'evidence'", "x.id"), vnext_items_evidence: await t("vnext_items", "x.kind = 'evidence'", "x.id"),
          vnext_situations: await t("vnext_situations", "true", "x.id"), vnext_turns: await t("vnext_turns", "true", "x.id"), vnext_marks: await t("vnext_marks", "true", "x.kind, x.item_id"),
          vnext_request_log: await t("vnext_request_log", "true", "x.id"), vnext_model_usage: await t("vnext_model_usage", "true", "x.id"), vnext_shadow_observations: await t("vnext_shadow_observations", "true", "x.id"),
          vnext_source_cursors: await t("vnext_source_cursors", "true", "x.google_account_id"), vnext_shadow_enrollment: await t("vnext_shadow_enrollment", "true", "x.google_account_id"),
        };
      };
      const before = await snapshot();
      const store = new ShadowStore(c, tenant, account);
      type Legacy = Record<string, unknown> & { id: string; eventId: string; subject: string; predicate: string; refs?: Record<string, string[]>; readings?: { model: unknown } };
      const all = (await store.loadEvidenceRows()).map((r) => ({ rowEvent: r.event_id, data: r.data as Legacy }));
      const foreign = all.filter((r) => r.data.eventId !== r.rowEvent).length;
      const legacy = all.filter((r) => r.data.eventId === r.rowEvent && r.data.refs !== undefined);
      const hashCount = (rows: { data: Legacy }[]) => rows.reduce((n, r) => n + Object.values(r.data.refs ?? {}).flat().length, 0);
      if (!legacy.length) { console.log(JSON.stringify({ target, nothingToScrub: true, evidenceRows: all.length })); return; }
      // Hash equality → relations, per kind, within one sending organisation.
      const markers = legacy.filter((r) => r.data.predicate === "read");
      const relations = new Map<string, { kind: "same_reference" | "same_amount"; eventId: string }[]>();
      for (const a of markers) for (const b of markers) {
        if (a.data.eventId >= b.data.eventId || !orgOfSubject(a.data.subject) || orgOfSubject(a.data.subject) !== orgOfSubject(b.data.subject)) continue;
        const ra = a.data.refs ?? {}, rb = b.data.refs ?? {};
        const shared = (k: string) => (ra[k] ?? []).some((h) => (rb[k] ?? []).includes(h));
        const kind = shared("invoice") || shared("case") ? "same_reference" : shared("amount") ? "same_amount" : null;
        if (!kind) continue;
        relations.set(a.data.eventId, [...(relations.get(a.data.eventId) ?? []), { kind, eventId: b.data.eventId }]);
        relations.set(b.data.eventId, [...(relations.get(b.data.eventId) ?? []), { kind, eventId: a.data.eventId }]);
      }
      const stamp = "3ac-reread"; // the read that produced them; one stamp for every claim of an event
      const rewritten = legacy.map((r) => {
        const { refs: _drop, ...rest } = r.data;
        return { ...rest, readAt: stamp, ...(r.data.predicate === "read" ? { relations: relations.get(r.data.eventId) ?? [], attempt: rest.readings?.model ? 2 : 1 } : {}) } as Legacy;
      });
      const byPredicate = (rows: { predicate: string }[]) => rows.reduce<Record<string, number>>((m, r) => ((m[r.predicate] = (m[r.predicate] ?? 0) + 1), m), {});
      const relList = [...relations.values()].flat();
      const plan = {
        target, worktreeBranch: "feat/vnext-agent-architecture (checked by the caller)",
        rowsAffected: legacy.length, evidenceRowsTotal: all.length, rowsNamingAnotherEvent: foreign,
        newRowIds: rewritten.filter((x) => !legacy.some((l) => l.data.id === x.id)).length,
        events: { before: new Set(legacy.map((r) => r.data.eventId)).size, after: new Set(rewritten.map((r) => r.eventId)).size },
        claimsBefore: byPredicate(legacy.map((r) => r.data)), claimsAfter: byPredicate(rewritten),
        semanticDifferences: legacy.filter((l, i) => semantic(l.data) !== semantic(rewritten[i]!)).length,
        relations: { before: legacy.filter((r) => r.data.relations !== undefined).length, after: { same_reference: relList.filter((r) => r.kind === "same_reference").length / 2, same_amount: relList.filter((r) => r.kind === "same_amount").length / 2 } },
        hashes: { rowsBefore: legacy.length, valuesBefore: hashCount(legacy), rowsAfter: rewritten.filter((r) => r.refs !== undefined).length },
        lost: "only the salted hash values themselves; readAt and attempt are added",
        invalidAfter: rewritten.filter((x) => !validEvidence(x)).length,
        tables: before,
      };
      console.log(JSON.stringify(plan, null, 1));
      if (plan.invalidAfter || plan.semanticDifferences || plan.newRowIds || plan.events.before !== plan.events.after) throw new Error("refusing to write: an invariant does not hold");
      if (!flag("write")) { console.log("dry run: nothing written (add --write)"); return; }
      await store.saveEvidence(rewritten as never);
      // Re-check inside the same transaction; any failure throws and the transaction is rolled back.
      const reloaded = (await store.loadEvidenceRows()).map((r) => r.data as Legacy);
      const after = await snapshot();
      const changedTables = Object.keys(before).filter((k) => JSON.stringify(before[k as keyof typeof before]) !== JSON.stringify(after[k as keyof typeof after]));
      const loadable = await store.loadEvidence();
      const sameSemantics = legacy.every((l) => { const r = reloaded.find((x) => x.id === l.data.id); return r !== undefined && semantic(r) === semantic(l.data); });
      const verify = {
        rowsHandled: legacy.filter((l) => reloaded.some((x) => x.id === l.data.id && x.refs === undefined)).length,
        hashesRemaining: reloaded.filter((x) => x.refs !== undefined).length,
        semanticClaimsUnchanged: sameSemantics, claimCount: { before: legacy.length, after: reloaded.length },
        loadableForReplay: loadable.length, eventsWithEvidence: new Set(loadable.map((x) => x.eventId)).size,
        changedTables, evidenceRowCount: { before: before.vnext_items_evidence.n, after: after.vnext_items_evidence.n },
      };
      console.log(JSON.stringify({ verify }, null, 1));
      const ok = verify.rowsHandled === legacy.length && verify.hashesRemaining === 0 && sameSemantics && verify.loadableForReplay === legacy.length
        && changedTables.length === 1 && changedTables[0] === "vnext_items_evidence" && verify.evidenceRowCount.before === verify.evidenceRowCount.after;
      if (!ok) throw new Error("post-write check failed: rolled back, nothing changed");
      console.log("written and verified; the transaction commits.");
    });
  } finally { await db.end(); }
}

/** `identity list|confirm|revoke`: the only writer of the identity store. Run by the user; nothing here is inferred. */
function identity(): void {
  const sub = args[1], account = opt("account"), address = opt("address");
  const store = new IdentityStore();
  if (!account) throw new Error("--account is required");
  if (sub === "list") { console.log(JSON.stringify(store.list(account), null, 1)); return; }
  if (!address) throw new Error("--address is required");
  if (sub === "confirm") console.log(`${store.confirm(account, address)}: takes effect on the next run or replay`);
  else if (sub === "revoke") console.log(`${store.revoke(account, address)}: takes effect on the next run or replay`);
  else throw new Error("identity list | confirm | revoke");
}

async function enroll(remove: boolean): Promise<void> {
  const account = opt("account"), tenant = opt("tenant"), user = opt("user");
  if (!account || !tenant || !user) throw new Error("--account, --tenant and --user are required");
  const db = new ShadowDb();
  try {
    await db.withTenant(tenant, user, async (c) => {
      if (remove) {
        const r = await c.query("SELECT * FROM vnext_purge_account($1)", [account]);
        console.log(`unenrolled ${account}; purged: ${r.rows.map((x: { tbl: string; removed: string }) => `${x.tbl}=${x.removed}`).join(", ")}`);
      } else {
        await c.query("INSERT INTO vnext_shadow_enrollment (tenant_id, user_id, google_account_id, retention_days) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, google_account_id) DO UPDATE SET unenrolled_at = NULL, retention_days = EXCLUDED.retention_days", [tenant, user, account, Number(opt("retention-days") ?? 30)]);
        console.log(`enrolled ${account} for ${tenant}/${user}`);
      }
    });
  } finally { await db.end(); }
}

/**
 * Phase 3A-VS: every arm on the frozen corpus, the same reasoning question for each labelled Situation, repeated
 * `--reps` times (temperature 0; repetitions measure sampling noise), then the scores and the answer differences
 * between arms. A vs N (the null arm, a cosmetic change) is the noise floor every other difference must clear.
 */
async function abRun(): Promise<void> {
  const corpusFile = opt("corpus"), labelsFile = opt("labels");
  if (!corpusFile || !labelsFile) throw new Error("--corpus and --labels are required");
  const cachePath = opt("cache") ?? path.join(path.dirname(corpusFile), "ab-cache-v2.json");
  const reps = Number(opt("reps") ?? 3);
  const { readCorpus } = await import("./corpus.ts");
  const ab = await import("../verified-state/ab.ts");
  const { MODEL_IDS } = await import("./modelRouter.ts");
  const corpus = readCorpus(corpusFile);
  const labels = (JSON.parse(readFileSync(labelsFile, "utf8")) as { labels: Record<string, import("../verified-state/ab.ts").Label> }).labels;
  const ids = Object.keys(labels);
  // --model <key of MODEL_IDS>: the reasoning model under test (2026-10-24 benchmark: haiku45 | sonnet45 | haiku55 | sonnet55). Default = the
  // original A/B's Haiku 4.5. Every answer is cached by model id, so a re-run with the same model calls nothing.
  const modelKey = (opt("model") ?? "haiku45") as keyof typeof MODEL_IDS;
  if (!(modelKey in MODEL_IDS)) throw new Error(`--model must be one of ${Object.keys(MODEL_IDS).join(", ")}`);
  const modelId = MODEL_IDS[modelKey];
  let backend: import("./modelRouter.ts").ModelBackend | null = null;
  if (!flag("offline")) {
    const { BedrockBackend } = await import("./bedrockBackend.ts");
    const b = new BedrockBackend();
    (b as unknown as { small: string }).small = modelId; backend = b;
    await b.complete({ modelClass: "small", purpose: "probe", system: "Reply with the single word OK.", user: "OK?", maxOutputTokens: 5 }); // fails loudly if the model is not invocable
  }
  const runs = Object.fromEntries(await Promise.all(ab.ARMS.map(async (arm) => [arm, await ab.runArm(corpus, arm, ids)] as const))) as Record<import("../verified-state/ab.ts").Arm, import("../verified-state/ab.ts").ArmRun>;
  const answers: Record<string, Map<string, import("../verified-state/ab.ts").Reasoned>[]> = {};
  for (let rep = 1; rep <= reps; rep++) for (const arm of ab.ARMS) {
    const ctxs = ids.map((id) => runs[arm].contexts.get(id)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    (answers[arm] ??= []).push(await ab.reason(backend, cachePath, ctxs, 0.6, modelId, rep));
  }
  const differ = (x: Map<string, import("../verified-state/ab.ts").Reasoned>, y: Map<string, import("../verified-state/ab.ts").Reasoned>, k: "user_action_now" | "next_move_owner") => ids.filter((id) => x.get(id)?.answer?.[k] !== y.get(id)?.answer?.[k]).length;
  const pairs: [string, string][] = [["A", "N"], ["A", "B2"], ["A", "B"], ["B2", "B"]];
  const out = {
    corpus: corpus.manifest.name, contentSha256: corpus.manifest.contentSha256, model: modelId, settings: ab.REASON_SETTINGS, reps, situations: ids.length,
    arms: Object.fromEntries(ab.ARMS.map((arm) => [arm, {
      levels: runs[arm].levels, canvas: runs[arm].canvas, ...(runs[arm].compiled ? { compiledState: runs[arm].compiled } : {}),
      scores: answers[arm]!.map((m) => ab.score(labels, runs[arm], m)),
    }])),
    answerDifferences: Object.fromEntries(pairs.map(([x, y]) => [`${x}-${y}`, answers[x]!.map((m, i) => ({ action: differ(m, answers[y]![i]!, "user_action_now"), owner: differ(m, answers[y]![i]!, "next_move_owner") }))])),
    repetitionNoise: Object.fromEntries(ab.ARMS.map((arm) => [arm, answers[arm]!.slice(1).map((m) => ({ action: differ(answers[arm]![0]!, m, "user_action_now"), owner: differ(answers[arm]![0]!, m, "next_move_owner") }))])),
    perSituation: Object.fromEntries(ids.map((id) => [id, Object.fromEntries(ab.ARMS.map((arm) => [arm, { level: runs[arm].contexts.get(id)?.level, chars: runs[arm].contexts.get(id)?.text.length, records: runs[arm].contexts.get(id)?.records, stale: runs[arm].contexts.get(id)?.staleRecords, action: answers[arm]!.map((m) => m.get(id)?.answer?.user_action_now), owner: answers[arm]!.map((m) => m.get(id)?.answer?.next_move_owner) }]))])),
  };
  console.log(JSON.stringify(out, null, 1));
}

/** Write the frozen corpus: what an offline evaluation or the A/B needs, read from the database (nothing written to it). */
async function freeze(): Promise<void> {
  const account = opt("account"), tenant = opt("tenant"), user = opt("user"), out = opt("out"), from = opt("verdicts-from");
  if (!account || !tenant || !user || !out || !from) throw new Error("--account, --tenant, --user, --verdicts-from and --out are required");
  if (!/\/\.local\//.test(new URL(out, `file://${process.cwd()}/`).pathname)) throw new Error("refusing: the corpus must be written under vnext/.local/ (git-ignored)");
  const verdicts = (JSON.parse(readFileSync(from, "utf8")) as { after: { verdicts: Record<string, "consequential" | "low_value"> } }).after.verdicts;
  const { writeCorpus } = await import("./corpus.ts");
  const { execFileSync } = await import("node:child_process");
  const db = new ShadowDb();
  try {
    const c = await db.withTenant(tenant, user, async (cl) => {
      const store = new ShadowStore(cl, tenant, account);
      const email = (await cl.query("SELECT email FROM google_accounts WHERE tenant_id=$1 AND id=$2", [tenant, account])).rows[0]?.email as string;
      const at = (await cl.query("SELECT max(observed_at) AS t FROM vnext_events WHERE tenant_id=$1 AND google_account_id=$2", [tenant, account])).rows[0]?.t as Date;
      const cursor = await store.loadCursor();
      const items = await store.loadItems();
      return { email, at, cursor, events: await store.loadEvents(), items, skipped: store.skippedItems ?? 0, evidence: await store.loadEvidence() };
    });
    const known = new Set(c.events.map((e) => e.event.providerRef.objectId));
    const unknown = Object.keys(verdicts).filter((k) => !known.has(k));
    if (unknown.length) throw new Error(`refusing: ${unknown.length} recorded verdict(s) name messages outside this corpus`);
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const written = writeCorpus(out, { accountEmail: c.email, selfIdentities: loadSelfIdentities(account), events: c.events, items: c.items, evidence: c.evidence, verdicts }, {
      name: path.basename(out, ".json"), createdAt: new Date().toISOString(), sourceCommit: commit, tenantId: tenant, userId: user, accountId: account,
      replayAt: c.at.toISOString(), cursor: { historyId: c.cursor.historyId, backfillComplete: c.cursor.backfillComplete },
    });
    console.log(JSON.stringify({ written: out, skippedCorruptedItemRows: c.skipped, manifest: written.manifest }, null, 1));
  } finally { await db.end(); }
}

/** Replay the stored events of one account through the current pipeline. Reads the database; writes nothing; no Gmail. */
async function evaluate(): Promise<void> {
  const corpusFile = opt("corpus");
  if (corpusFile) {
    // Offline: the frozen corpus alone. No database, no Gmail, no model (recorded verdicts).
    const { readCorpus } = await import("./corpus.ts");
    const { evaluateFrozen } = await import("./evaluate.ts");
    const c = readCorpus(corpusFile);
    const m = c.manifest;
    const result = await evaluateFrozen({ session: { tenantId: m.tenantId, userId: m.userId }, accountId: m.accountId, accountEmail: c.accountEmail, selfIdentities: c.selfIdentities, now: m.replayAt, events: c.events, items: c.items, evidence: flag("no-evidence") ? [] : c.evidence, verdicts: c.verdicts });
    console.log(JSON.stringify({ corpus: m.name, contentSha256: m.contentSha256, after: result }, null, 1));
    const a = result.attention;
    console.error(`\nattention: needs_you ${a.needs_you} · must_know ${a.must_know} · watching ${a.watching} · not_fully_understood ${a.not_fully_understood} · quiet ${a.quiet} · situations ${result.situations.length} · canvas ${result.canvas.status} · model ${result.model.adjudications} calls`);
    return;
  }
  const account = opt("account"), tenant = opt("tenant"), user = opt("user");
  if (!account || !tenant || !user) throw new Error("--account, --tenant and --user are required");
  const db = new ShadowDb();
  try {
    const { evaluateFrozen } = await import("./evaluate.ts");
    const loaded = await db.withTenant(tenant, user, async (c) => {
      const store = new ShadowStore(c, tenant, account);
      const email = (await c.query("SELECT email FROM google_accounts WHERE tenant_id=$1 AND id=$2", [tenant, account])).rows[0]?.email as string;
      const before = (await c.query("SELECT state, state_cause, count(*)::int AS n FROM vnext_situations WHERE tenant_id=$1 AND google_account_id=$2 GROUP BY 1,2 ORDER BY 3 DESC", [tenant, account])).rows;
      const at = (await c.query("SELECT max(observed_at) AS t FROM vnext_events WHERE tenant_id=$1 AND google_account_id=$2", [tenant, account])).rows[0]?.t as Date;
      const items = await store.loadItems();
      return { email, before, at, events: await store.loadEvents(), items, skipped: store.skippedItems, evidence: await store.loadEvidence(), spent: await store.spentTodayUsd() };
    });
    let adjudicate: Parameters<typeof evaluateFrozen>[0]["adjudicate"];
    if (!flag("dry-model")) {
      const { BedrockBackend } = await import("./bedrockBackend.ts");
      const { ModelBudget, adjudicateNotice, MODEL_IDS } = await import("./modelRouter.ts");
      const backend = new BedrockBackend(); (backend as unknown as { small: string }).small = MODEL_IDS.haiku45;
      const budget = new ModelBudget({ dailyCapUsd: 1, spentTodayUsd: loaded.spent, runCapUsd: 0.05 });
      adjudicate = (subject, org) => adjudicateNotice(backend, budget, subject, org);
    }
    const result = await evaluateFrozen({ session: { tenantId: tenant, userId: user }, accountId: account, accountEmail: loaded.email, selfIdentities: flag("no-identities") ? [] : loadSelfIdentities(account), assumeSecondMailboxConnected: flag("assume-second-mailbox"), now: loaded.at.toISOString(), events: loaded.events, items: loaded.items, evidence: flag("no-evidence") ? [] : loaded.evidence, adjudicate });
    console.log(JSON.stringify({ before: loaded.before, after: result, skippedItemRows: loaded.skipped }, null, 1));
    const a = result.attention;
    console.error(`\nattention: needs_you ${a.needs_you} · must_know ${a.must_know} · watching ${a.watching} · not_fully_understood ${a.not_fully_understood} · quiet ${a.quiet} · situations ${result.situations.length} · canvas ${result.canvas.status} · model ${result.model.adjudications} calls, ${result.model.inputTokens}/${result.model.outputTokens} tokens, $${result.model.costUsd.toFixed(4)}`);
  } finally { await db.end(); }
}

switch (command) {
  case "evaluate": await evaluate(); break;
  case "freeze": await freeze(); break;
  case "ab": await abRun(); break;
  case "identity": identity(); break;
  case "evidence-scrub": await evidenceScrub(); break;
  case "once": await (flag("fixtures") ? fixturesRun() : liveRun()); break;
  case "enroll": await enroll(false); break;
  case "unenroll": await enroll(true); break;
  case "probe-models": { const { BedrockBackend } = await import("./bedrockBackend.ts"); console.log(JSON.stringify(await new BedrockBackend().probe())); break; }
  default: console.log("usage: shadow once [--fixtures | --account <uuid> --max-bodies N --dry-model] | enroll | unenroll | probe-models | evaluate | identity list|confirm|revoke");
}
