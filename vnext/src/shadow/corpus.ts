/**
 * Frozen evidence corpus (Phase 3A-C → 3A-VS): one replayable file with everything an evaluation needs and nothing it
 * does not. Events are the normalized metadata the shadow tables already hold (author, participants, subject,
 * category, ids); readings and body-evidence claims are the stored derived items; header verdicts are the recorded
 * small-model answers, so a replay never asks again. No body, excerpt, reference or amount is in it.
 * The file lives under vnext/.local/ (git-ignored), is written owner-read/write only, and carries a manifest with
 * counts and a SHA-256 of its content so a later replay can prove it ran on exactly this corpus.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { validEvidence, type EvidenceItem } from "../evidence.ts";
import type { StoredEvent, StoredItems } from "./store.ts";

export interface CorpusFile {
  manifest: {
    name: string; createdAt: string; sourceCommit: string; tenantId: string; userId: string; accountId: string;
    replayAt: string; cursor: { historyId: string | null; backfillComplete: boolean };
    counts: { events: number; itemRows: number; evidenceClaims: number; eventsWithEvidence: number; verdicts: number };
    contentSha256: string; note: string;
  };
  accountEmail: string; selfIdentities: string[];
  events: StoredEvent[]; items: StoredItems[]; evidence: EvidenceItem[];
  verdicts: Record<string, "consequential" | "low_value">;
}

const digest = (c: Omit<CorpusFile, "manifest">) => createHash("sha256").update(JSON.stringify(c)).digest("hex");

export function writeCorpus(file: string, c: Omit<CorpusFile, "manifest">, meta: Omit<CorpusFile["manifest"], "counts" | "contentSha256" | "note">): CorpusFile {
  if (c.evidence.some((x) => !validEvidence(x))) throw new Error("refusing to freeze: an evidence claim fails the shape check");
  const body = JSON.stringify(c);
  if (/"refs"\s*:/.test(body)) throw new Error("refusing to freeze: a reference field is present");
  const out: CorpusFile = {
    manifest: { ...meta, counts: { events: c.events.length, itemRows: c.items.reduce((n, i) => n + i.items.length, 0), evidenceClaims: c.evidence.length, eventsWithEvidence: new Set(c.evidence.map((x) => x.eventId)).size, verdicts: Object.keys(c.verdicts).length },
      contentSha256: digest(c), note: "Metadata, derived readings and closed-vocabulary evidence only. No message body, excerpt, reference or amount. Personal data (addresses, subjects): keep local, delete after the A/B decision." },
    ...c,
  };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
  chmodSync(file, 0o600);
  return out;
}

/** Load and verify: the content hash must match the manifest, every claim must pass the shape check. */
export function readCorpus(file: string): CorpusFile {
  const c = JSON.parse(readFileSync(file, "utf8")) as CorpusFile;
  const { manifest, ...content } = c;
  if (digest(content) !== manifest.contentSha256) throw new Error(`corpus ${file} does not match its manifest hash`);
  if (c.evidence.some((x) => !validEvidence(x))) throw new Error(`corpus ${file} carries an invalid evidence claim`);
  return c;
}
