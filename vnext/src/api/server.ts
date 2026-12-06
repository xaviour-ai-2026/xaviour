/**
 * Local vNext web server (client projection v1). Lives outside src/shadow on purpose: the shadow is read-only (its
 * boundary test forbids any write path), and this server accepts decisions. It serves the Enterprise canvas (vnext/web) and the vNext API
 * (src/api/handler.ts) on 127.0.0.1 only. Data is either the synthetic demo (default, invented people) or the frozen
 * 3A-C corpus (--corpus, personal data, replayed offline). Everything lives in memory: decisions and corrections change
 * this process only and are gone when it stops. No database, no Gmail, no model, no AWS.
 * There is no login: the single session is the dataset's own, fixed by the server and never read from a request. That is
 * acceptable only because the server listens on the loopback interface; a production route must take the session from
 * its authentication instead. Every request must name this server's own host (no DNS rebinding); POSTs must be JSON
 * from this same origin.
 * Each API request first moves the in-memory clock to real time and renews the source leases as a successful read would
 * (the source is treated as read just now; the UI says so). Nothing is fetched or ingested.
 * Run: npm run web -- [--corpus [file] | --scenarios [--payments]] [--port 4177]
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDemo, DEMO_SESSION } from "./demo.ts";
import { handle } from "./handler.ts";
import { wake } from "../orchestrator.ts";
import type { Sys } from "../system.ts";
import type { Session } from "../types.ts";

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const corpusArg = args.includes("--corpus") ? (opt("corpus")?.startsWith("--") ? undefined : opt("corpus")) : null;
const port = Number(opt("port") ?? 4177);
const LOCAL_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
const STATIC: Record<string, string> = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/layout.js": "layout.js", "/orbit.js": "orbit.js", "/app.css": "app.css", "/canvas.css": "canvas.css" };
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const SECURITY = {
  "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

interface Dataset { sys: Sys; session: Session; kind: "demo" | "corpus"; name: string; note: string }
async function load(): Promise<Dataset> {
  if (args.includes("--scenarios")) {
    const { buildScenarios, SCENARIO_SESSION, PAYMENT_PREVIEW_MAIL } = await import("./scenarios.ts");
    // --payments: preview-only extra mail (one per payment evidence state); read on every load, so it survives /local/reset.
    return { sys: buildScenarios(undefined, { extra: args.includes("--payments") ? PAYMENT_PREVIEW_MAIL : [], reconcile: args.includes("--reconcile") }), session: SCENARIO_SESSION, kind: "demo", name: "Decision scenarios", note: "Invented people: one case per decision class. Changes stay in memory." };
  }
  if (corpusArg === null) return { sys: buildDemo(), session: DEMO_SESSION, kind: "demo", name: "Synthetic demo", note: "Invented people and companies. Changes stay in this browser session's server memory." };
  const { loadCorpusSystem, DEFAULT_CORPUS } = await import("../shadow/projectionCorpus.ts");
  const c = await loadCorpusSystem(corpusArg ?? DEFAULT_CORPUS);
  return { sys: c.sys, session: c.session, kind: "corpus", name: `Frozen corpus ${c.manifest.name}`, note: "Real mail replayed offline (no Gmail call). Changes stay in memory only and are never written back." };
}
// --reconcile: local preview of the owner-only feedback options on invented data (this tool is never deployed).
const loadData = async (): Promise<Dataset> => { const d = await load(); if (args.includes("--reconcile")) d.sys.reconcile = true; return d; };
let data = await loadData();
let wall = Date.now();

/**
 * Real time passes on the in-memory clock; each source's lease is renewed as a successful read would renew it (nothing
 * is fetched or ingested: a replayed corpus must not see its own messages again); then any deferral that came due.
 */
function tick(): void {
  const now = Date.now();
  data.sys.clock.advance(now - wall); wall = now;
  for (const a of data.sys.accounts) data.sys.leases.renew(a.accountId, a.source);
  wake(data.sys);
}

function send(res: ServerResponse, status: number, body: string, type = "application/json; charset=utf-8"): void {
  res.writeHead(status, { ...SECURITY, "content-type": type });
  res.end(body);
}
async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new Error("too large"); chunks.push(c as Buffer); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
}

/** In-memory drafts for the local composer stand-in: one send per draft, an edited revision refused, like the app. */
const localDrafts = new Map<string, { revision: string; contentHash: string; to: { name: string; address: string }[]; subject: string; body: string }>();
let localSeq = 0;
function composeStub(pathname: string, method: string, body: unknown): { status: number; body: unknown } | null {
  if (method !== "POST" || !pathname.startsWith("/api/vnext/compose")) return null;
  const p = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (pathname === "/api/vnext/compose") {
    const intent = typeof p.intent === "string" ? p.intent.trim() : "";
    if (!intent) return { status: 400, body: { error: "invalid_request", reasons: ["COMPOSE"] } };
    const recipients = (Array.isArray(p.recipients) ? p.recipients : []).map((r) => { const o = r as { ref?: string; address?: string }; return o.address ? { name: o.address, address: o.address } : { name: `Known person ${String(o.ref).slice(0, 4)}`, address: `person-${String(o.ref).slice(0, 4)}@example.test` }; });
    return { status: 200, body: { draft: { subject: intent.split(/[.!?]/)[0]!.slice(0, 60) || "Hello", body: `${intent}\n\n(local stand-in: no model here)` }, recipients, sendsEnabled: true } };
  }
  if (pathname === "/api/vnext/compose/prepare") {
    const recipients = (Array.isArray(p.recipients) ? p.recipients : []).map((r) => { const o = r as { ref?: string; address?: string }; return o.address ? { name: o.address, address: o.address } : { name: `Known person ${String(o.ref).slice(0, 4)}`, address: `person-${String(o.ref).slice(0, 4)}@example.test` }; });
    const subject = String(p.subject ?? "").trim(), text = String(p.body ?? "").trim();
    if (!recipients.length || !subject || !text) return { status: 400, body: { error: "invalid_request", reasons: ["PREPARE"] } };
    const id = `local-draft-${++localSeq}`, revision = `rev-${localSeq}`, contentHash = "0".repeat(60) + String(localSeq).padStart(4, "0");
    localDrafts.set(id, { revision, contentHash, to: recipients, subject, body: text });
    return { status: 200, body: { review: { draftProposalId: `local-prop-${localSeq}`, draftId: id, revision, threadId: `th-${localSeq}`, to: recipients, subject, body: text, contentHash }, sendsEnabled: true } };
  }
  if (pathname === "/api/vnext/compose/send") {
    const d = localDrafts.get(String(p.draftId));
    if (!d) return { status: 409, body: { error: "refused", reasons: ["INVALID_RESOURCE"] } };
    if (d.contentHash !== p.contentHash) return { status: 409, body: { error: "refused", reasons: ["STALE_CONTENT"] } };
    if (d.revision !== p.revision) return { status: 409, body: { error: "refused", reasons: ["STALE_REVISION"] } };
    localDrafts.delete(String(p.draftId)); // consumed on send, exactly as Gmail does
    return { status: 200, body: { result: { ok: true, status: "executed", verified: true }, receipt: { messageId: `local-sent-${localSeq}`, threadId: "", sentAt: new Date().toISOString(), to: d.to.map((x) => x.address), subject: d.subject, executionId: `local-ex-${localSeq}`, approvedBy: "local", summary: "Local stand-in: nothing left this machine." } } };
  }
  return null;
}
/** Local stand-ins for the routes the slice cannot answer here: …/revise (the app's model) and /api/data (the classic
 *  Tidy plan and jobs). The app's response shapes, in memory, labelled local; nothing leaves this machine. */
let localJob: Record<string, unknown> | null = null;
function dockStub(pathname: string, method: string, body: unknown): { status: number; body: unknown } | null {
  const p = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (method === "POST" && /^\/api\/vnext\/situations\/[a-z]+-\d{1,9}\/revise$/.test(pathname)) {
    const text = typeof p.body === "string" ? p.body.trim() : "", instr = typeof p.instruction === "string" ? p.instruction.trim() : "";
    if (!text || !instr) return { status: 400, body: { error: "invalid_request", reasons: ["REVISE"] } };
    return { status: 200, body: { body: text.replace(/^(Hi|Hello)\b/, "Dear").replace(/\n\n(Best|Thanks|Best regards),/, "\n\nKind regards,") + (/Dear|Kind regards/.test(text) ? "\n\n(local stand-in)" : "") } };
  }
  if (pathname !== "/api/data") return null;
  const now = new Date().toISOString();
  if (method === "GET") return { status: 200, body: { tidy: { itemsUnderstood: 9, safeToTidy: localJob && localJob.status === "complete" ? 0 : 3, items: [], categories: [{ key: "promotions", label: "Promotions", count: 2 }, { key: "newsletters", label: "Newsletters", count: 1 }],
    examples: ["Local Shop", "Local Weekly"], recurring: [], protectedGroups: [{ key: "records", label: "Records", count: 4 }], continuousTidy: false } } };
  const m = String(p.method ?? "");
  if (m === "tidyJobStatus") return { status: 200, body: localJob };
  if (m === "tidyHistory") return { status: 200, body: localJob ? [{ auditId: "local-audit-1", at: now, action: "archive", itemCount: 3, undoneAt: localJob.status === "undone" ? now : null, undoOfAuditId: null }] : [] };
  if (m === "tidyStartJob") { localJob = { jobId: "local-job-1", status: "complete", approved: 3, moved: 3, skipped: 0, review: 0, failed: 0, restored: 0, startedAt: now, completedAt: now, undoneAt: null, origin: "manual", outcome: "local stand-in" }; return { status: 200, body: localJob }; }
  if (m === "tidyUndoJob" && localJob) { localJob = { ...localJob, status: "undone", restored: 3, undoneAt: now }; return { status: 200, body: localJob }; }
  return { status: 400, body: { error: "invalid_request" } };
}

const server = createServer(async (req, res) => {
  try {
    // DNS rebinding: a page on another name that resolves to 127.0.0.1 must not read this server. Only our own host.
    if (!LOCAL_HOSTS.has(String(req.headers.host ?? ""))) return send(res, 421, JSON.stringify({ error: "wrong_host" }));
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    // The V4 canvas (web/v4), served as production serves it at /v4 (apps/web/server/vnext/v4.ts): asset paths under /v4/assets.
    const v4 = req.method === "GET" ? /^\/v4(?:\/assets\/([a-z0-9-]+\.(?:js|css)))?$/.exec(url.pathname) : null;
    if (v4) {
      const file = v4[1] ?? "index.html";
      let text: string;
      try { text = readFileSync(path.join(WEB, "v4", file), "utf8"); } catch { return send(res, 404, "Not found", "text/plain; charset=utf-8"); }
      if (!v4[1]) text = text.replace(/="([a-z0-9-]+\.(?:js|css))"/g, '="/v4/assets/$1"');
      return send(res, 200, text, TYPES[path.extname(file)]);
    }
    // Dock & Focus (web/dock), served as production serves it at /dock: assets under /dock/assets, V4's binding at /v4/assets.
    const dock = req.method === "GET" ? /^\/dock(?:\/assets\/([a-z0-9-]+\.(?:js|css)))?$/.exec(url.pathname) : null;
    if (dock) {
      const file = dock[1] ?? "index.html";
      let text: string;
      try { text = readFileSync(path.join(WEB, "dock", file), "utf8"); } catch { return send(res, 404, "Not found", "text/plain; charset=utf-8"); }
      if (!dock[1]) text = text.replace(/="([a-z0-9-]+\.(?:js|css))"/g, '="/dock/assets/$1"');
      return send(res, 200, text, TYPES[path.extname(file)]);
    }
    if (req.method === "GET" && STATIC[url.pathname]) {
      const file = STATIC[url.pathname]!;
      return send(res, 200, readFileSync(path.join(WEB, file), "utf8"), TYPES[path.extname(file)]);
    }
    if (url.pathname === "/local/dataset" && req.method === "GET") return send(res, 200, JSON.stringify({ kind: data.kind, name: data.name, note: data.note }));
    if (url.pathname.startsWith("/api/vnext/") || url.pathname.startsWith("/local/") || url.pathname === "/api/data") {
      if (req.method === "POST") {
        // Same origin and JSON only: a page elsewhere cannot post to this local server.
        const origin = req.headers.origin;
        if ((origin && !LOCAL_HOSTS.has(origin.replace(/^http:\/\//, ""))) || !String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 403, JSON.stringify({ error: "forbidden" }));
      }
      if (url.pathname === "/local/reset" && req.method === "POST") { data = await loadData(); wall = Date.now(); localJob = null; return send(res, 200, JSON.stringify({ reset: true })); }
      let body: unknown = null;
      if (req.method === "POST") { try { body = await readJson(req); } catch { return send(res, 400, JSON.stringify({ error: "invalid_request", reasons: ["JSON"] })); } }
      tick();
      // Local stand-in for the app's composer routes (the slice has no model and no Gmail): the exact response shapes
      // of apps/web server/vnext (compose, compose/prepare, compose/send), in memory, so the canvas flow can be driven here.
      const stub = composeStub(url.pathname, req.method ?? "GET", body) ?? dockStub(url.pathname, req.method ?? "GET", body);
      if (stub) return send(res, stub.status, JSON.stringify(stub.body));
      const r = handle(data.sys, data.session, req.method ?? "GET", url.pathname + url.search, body);
      return send(res, r.status, JSON.stringify(r.body));
    }
    send(res, 404, JSON.stringify({ error: "not_found" }));
  } catch (err) {
    console.error("[vnext-web] request failed:", (err as Error).message);
    send(res, 500, JSON.stringify({ error: "internal" }));
  }
});
server.listen(port, "127.0.0.1", () => console.log(`[vnext-web] ${data.name} on http://127.0.0.1:${port} (local only, in memory)`));
