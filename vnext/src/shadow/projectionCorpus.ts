/**
 * The frozen 3A-C corpus as an in-memory vNext system, for the client projection (local web client and its tests).
 * No database, no Gmail, no model: the corpus's recorded readings, body evidence and header verdicts are replayed
 * through the current pipeline (src/shadow/evaluate.ts) and the replayed system is kept so the API can read it and
 * take decisions on it. Everything stays in memory and is gone when the process ends; nothing is written back.
 * The corpus holds personal data (subjects, addresses): it is read from vnext/.local only and never copied out.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Sys } from "../system.ts";
import type { Session } from "../types.ts";
import { readCorpus, type CorpusFile } from "./corpus.ts";
import { evaluateFrozen, type EvalResult } from "./evaluate.ts";

/** Default location of the frozen corpus (git-ignored). VNEXT_CORPUS overrides it. */
export const DEFAULT_CORPUS = process.env.VNEXT_CORPUS ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.local/corpus/3ac-2026-10-05.json");

export async function loadCorpusSystem(file = DEFAULT_CORPUS): Promise<{ sys: Sys; session: Session; manifest: CorpusFile["manifest"]; baseline: EvalResult }> {
  const c = readCorpus(file); // verifies the content hash against the manifest
  const m = c.manifest;
  const session: Session = { tenantId: m.tenantId, userId: m.userId };
  let sys: Sys | undefined;
  const baseline = await evaluateFrozen({
    session, accountId: m.accountId, accountEmail: c.accountEmail, selfIdentities: c.selfIdentities, now: m.replayAt,
    events: c.events, items: c.items, evidence: c.evidence, verdicts: c.verdicts, inspect: (s) => { sys = s; },
  });
  if (!sys) throw new Error("corpus replay did not hand back its system");
  return { sys, session, manifest: m, baseline };
}
