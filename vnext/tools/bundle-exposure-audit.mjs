/**
 * Browser exposure audit for vNext (run after `pnpm --filter @xaviour/web build`). The security boundary is server-side
 * execution and data access, not obfuscation: this proves nothing of vNext's algorithms, no secret and no source map
 * reaches a browser. It scans every file a browser can receive:
 *   apps/web/.next/static/**          the production client bundle (JS, CSS, maps)
 *   vnext/web/*                       the canvas files /vnext/assets serves (presentation only, by design)
 * and checks next.config for browser source maps and the source tree for NEXT_PUBLIC_* variables.
 * Exits non-zero on any finding. Read-only.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STATIC = path.join(root, "apps/web/.next/static");
const CANVAS = path.join(root, "vnext/web");

const walk = (dir) => readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok, detail });

// vNext server logic: function names and internal notes that exist only in correlation, attention, Guardian, decision
// and state code. Closed projection codes (a reason code, an item kind such as "possible_ask") and the action engine's
// public action vocabulary (SEND_EMAIL, used by the existing compose UI) are API contract, not logic: not listed.
const ALGORITHM = ["explainAttention", "attentionOf", "derive(", "Correlator", "correlator.", "processPending", "runTurn", "openDecision", "prepareWithGuardian",
  "classifyAutomated", "machineKey", "confirmedDeadline", "refreshLive", "authorizeApproval", "approveThroughPort", "failSend", "openLedger", "NoExecutor",
  "no Executor is connected", "REPLY_ALREADY_SENT", "HUMAN_ORIGIN_DERIVED_BY_SERVER", "PROPOSAL_WITHDRAWN", "ask-omission", "NOT_OVERRIDABLE",
  "vnext_event_log", "vnext_send_decisions", "vnext_user_actions", "PgStateStore", "journalEntryFor", "snapshotState", "rebuild(", "readerOf", "relateBodies",
  "listExecutionsForProposal", "engineSendPort", "pgSendJournal", "journalApplied", "withTenantTransaction", "set_config("];
const SECRET = [/AKIA[0-9A-Z]{16}/, /ya29\.[\w-]{20,}/, /GOCSPX-[\w-]{10,}/, /\bsk-[A-Za-z0-9]{20,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b1\/\/0[\w-]{30,}/, /eyJ[\w-]{20,}\.[\w-]{20,}\.[\w-]{10,}/,
  /XAVIOUR_(DB|KMS|TOKEN|SECRET|IOS_OAUTH|INVITED)[A-Z_]*/, /token_kek|RUNTIME_SECRET|refresh_token/i];

const staticFiles = walk(STATIC);
const maps = staticFiles.filter((f) => f.endsWith(".map"));
check("no source map in the browser bundle (.next/static/**/*.map)", maps.length === 0, maps.slice(0, 3).join(", "));
const sourceMapRefs = staticFiles.filter((f) => f.endsWith(".js") && /\/\/# sourceMappingURL=/.test(readFileSync(f, "utf8")));
check("no sourceMappingURL comment in browser JS", sourceMapRefs.length === 0, sourceMapRefs.slice(0, 3).join(", "));
const config = readFileSync(path.join(root, "apps/web/next.config.ts"), "utf8");
check("next.config does not enable productionBrowserSourceMaps", !/productionBrowserSourceMaps\s*:\s*true/.test(config));

const scan = (files, label, patterns, kind) => {
  const hits = [];
  for (const f of files.filter((x) => /\.(js|css|html|json|txt)$/.test(x))) {
    const text = readFileSync(f, "utf8");
    for (const p of patterns) if (typeof p === "string" ? text.includes(p) : p.test(text)) hits.push(`${path.relative(root, f)}: ${String(p)}`);
  }
  check(`${label}: no ${kind}`, hits.length === 0, hits.slice(0, 6).join(" | "));
  return hits;
};
scan(staticFiles, "browser bundle", ALGORITHM, "vNext algorithm or server code");
scan(staticFiles, "browser bundle", SECRET, "secret or secret-bearing name");
const canvasFiles = walk(CANVAS);
scan(canvasFiles, "canvas files (/vnext/assets)", ALGORITHM, "vNext algorithm or server code");
scan(canvasFiles, "canvas files (/vnext/assets)", SECRET, "secret or secret-bearing name");
check("canvas files make no third-party request", canvasFiles.every((f) => !/https?:\/\/(?!localhost)[a-z0-9.-]+\.[a-z]{2,}/i.test(readFileSync(f, "utf8").replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, ""))));

// Client manifests: which modules Next ships to browsers. No vNext module may be a client module (minifier-proof).
const SERVER_APP = path.join(root, "apps/web/.next/server/app");
const manifests = walk(SERVER_APP).filter((f) => f.endsWith("client-reference-manifest.js") || f.endsWith(".rsc") || f.endsWith(".html"));
const inClient = manifests.filter((f) => /vnext\/src\/|server\/vnext\/|vnext\/web\//.test(readFileSync(f, "utf8")));
check(`no vNext module in any client manifest, RSC payload or prerendered HTML (${manifests.length} files)`, inClient.length === 0, inClient.slice(0, 3).map((f) => path.relative(root, f)).join(", "));
check("the gate's variables never reach the browser bundle", staticFiles.every((f) => !readFileSync(f, "utf8").includes("XAVIOUR_VNEXT")));

// NEXT_PUBLIC_*: every name the app reads, and whether any looks sensitive.
const src = walk(path.join(root, "apps/web")).filter((f) => !f.includes("node_modules") && !f.includes("/.next") && /\.(ts|tsx|mjs|js)$/.test(f));
const publicNames = new Set();
for (const f of src) for (const m of readFileSync(f, "utf8").matchAll(/NEXT_PUBLIC_[A-Z0-9_]+/g)) publicNames.add(m[0]);
const sensitive = [...publicNames].filter((n) => /KEY|SECRET|TOKEN|PASSWORD|DB|KMS|PRIVATE|CREDENTIAL/.test(n));
check(`NEXT_PUBLIC_* names in use: ${[...publicNames].join(", ") || "none"}`, sensitive.length === 0, sensitive.join(", "));
check("no vNext module imports NEXT_PUBLIC_*", walk(path.join(root, "vnext/src")).concat(walk(path.join(root, "apps/web/server/vnext"))).every((f) => !readFileSync(f, "utf8").includes("NEXT_PUBLIC_")));

console.log(`vNext browser exposure audit (${staticFiles.length} bundle files, ${canvasFiles.length} canvas files)`);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${!r.ok && r.detail ? `  [${r.detail}]` : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
