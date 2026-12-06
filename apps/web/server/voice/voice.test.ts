/**
 * Voice boundaries: what a spoken request may become, what a failed
 * transcription must NOT become, and that metering never becomes a second copy
 * of the user's words.
 *
 * No network and no OpenAI: the transcriber is injected. What is tested here is
 * the part that would be dangerous if it were wrong.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "../identity";
import { voiceIntent } from "./intent";
import {
  injectTranscriberForTests,
  TranscriptionError,
  type Transcript,
  type VoiceTranscriber,
} from "./VoiceTranscriber";
import { currentAllowance, recordUsage, WEEKLY_ALLOWANCE_SECONDS } from "./usage";
import { ensureIdentity } from "../db";
import pg from "pg";

// ── intent ───────────────────────────────────────────────────────────────────

describe("voice intent", () => {
  it("maps the three acceptance scenarios onto real capabilities", () => {
    assert.equal(voiceIntent("What's important tomorrow?"), "brief");
    assert.equal(voiceIntent("Draft a follow-up."), "draft");
    assert.equal(voiceIntent("Give them until tomorrow."), "hold");
  });

  it("recognises the natural ways of saying each one", () => {
    for (const phrase of ["what matters tomorrow", "what's on my plate", "who is waiting on me", "what did I miss"]) {
      assert.equal(voiceIntent(phrase), "brief", phrase);
    }
    for (const phrase of ["draft a reply", "write a follow-up", "reply to them", "compose a response",
                          "make a draft", "get a draft ready", "do a follow up", "draft it"]) {
      assert.equal(voiceIntent(phrase), "draft", phrase);
    }
    for (const phrase of ["what is important tomorrow", "what's happening tomorrow",
                          "what do I have tomorrow", "tell me about tomorrow"]) {
      assert.equal(voiceIntent(phrase), "brief", phrase);
    }
    for (const phrase of ["leave it with me", "give her until tomorrow", "hold off", "wait until Friday", "not yet"]) {
      assert.equal(voiceIntent(phrase), "hold", phrase);
    }
  });

  it("refuses to guess at anything the backend cannot do", () => {
    // These are all real capabilities of the WEB client that voice does not
    // expose. Answering a different question would be worse than saying no.
    for (const phrase of ["book me a flight to Berlin", "delete everything from Steven", "call Laura"]) {
      assert.equal(voiceIntent(phrase), "unclear", phrase);
    }
    assert.equal(voiceIntent(""), "unclear");
    assert.equal(voiceIntent("   "), "unclear");
  });

  it("never resolves a hold phrase into a send or a draft", () => {
    // The dangerous confusion: "leave it with me" must not become "write it".
    assert.notEqual(voiceIntent("leave it with me"), "draft");
    assert.notEqual(voiceIntent("give them until tomorrow"), "draft");
  });
});

// ── transcription failure ────────────────────────────────────────────────────

class FailingTranscriber implements VoiceTranscriber {
  private readonly kind: TranscriptionError["kind"];
  constructor(kind: TranscriptionError["kind"]) {
    this.kind = kind;
  }
  async transcribe(): Promise<Transcript> {
    throw new TranscriptionError(this.kind, `simulated ${this.kind}`);
  }
}

describe("transcription failure", () => {
  after(() => injectTranscriberForTests(null));

  it("surfaces every failure as itself — never as a plausible answer", async () => {
    for (const kind of ["no_credentials", "upstream", "too_large", "empty"] as const) {
      injectTranscriberForTests(new FailingTranscriber(kind));
      const { getVoiceTranscriber } = await import("./VoiceTranscriber");
      await assert.rejects(
        () => getVoiceTranscriber().transcribe(new Uint8Array([1]), "audio/m4a"),
        (err: unknown) => err instanceof TranscriptionError && err.kind === kind,
        `${kind} must propagate`,
      );
    }
  });
});

// ── metering ─────────────────────────────────────────────────────────────────

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";

describe("voice allowance", () => {
  const user: AuthenticatedUser = {
    tenantId: "voice-test-tenant",
    userId: `voice-user-${randomUUID().slice(0, 8)}`,
    sessionId: "test",
  };
  let admin: pg.Client;

  before(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await ensureIdentity(user);
  });

  after(async () => {
    await admin.query("DELETE FROM voice_usage WHERE tenant_id = $1", [user.tenantId]);
    await admin.query("DELETE FROM users WHERE tenant_id = $1", [user.tenantId]);
    await admin.query("DELETE FROM tenants WHERE id = $1", [user.tenantId]);
    await admin.end();
  });

  it("starts with the whole weekly allowance", async () => {
    const allowance = await currentAllowance(user);
    assert.equal(allowance.usedSeconds, 0);
    assert.equal(allowance.limitSeconds, WEEKLY_ALLOWANCE_SECONDS);
    assert.equal(allowance.exceeded, false);
  });

  it("counts seconds, and trips exactly at the limit", async () => {
    await recordUsage(user, { durationSeconds: 30, model: "gpt-transcribe" });
    let allowance = await currentAllowance(user);
    assert.equal(allowance.usedSeconds, 30);
    assert.equal(allowance.remainingSeconds, WEEKLY_ALLOWANCE_SECONDS - 30);
    assert.equal(allowance.exceeded, false);

    await recordUsage(user, {
      durationSeconds: WEEKLY_ALLOWANCE_SECONDS - 30,
      model: "gpt-transcribe",
    });
    allowance = await currentAllowance(user);
    assert.equal(allowance.exceeded, true);
    assert.equal(allowance.remainingSeconds, 0);
  });

  it("only counts the rolling seven-day window", async () => {
    await admin.query(
      `INSERT INTO voice_usage (tenant_id, user_id, model, duration_seconds, created_at)
       VALUES ($1, $2, 'gpt-transcribe', 600, now() - interval '8 days')`,
      [user.tenantId, user.userId],
    );
    const allowance = await currentAllowance(user);
    // The 8-day-old row must not be counted; the total is unchanged.
    assert.equal(allowance.usedSeconds, WEEKLY_ALLOWANCE_SECONDS);
  });

  it("the ledger has NOWHERE to put audio, a transcript or an intent", async () => {
    // The strongest privacy guarantee is structural: no content column exists,
    // so content cannot be written here by a later change without a migration.
    const r = await admin.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'voice_usage'`,
    );
    const columns = r.rows.map((row: { column_name: string }) => row.column_name).sort();
    assert.deepEqual(columns, [
      "created_at",
      "duration_seconds",
      "id",
      "model",
      "tenant_id",
      "user_id",
    ]);
  });

  it("one user's voice time is invisible to another", async () => {
    const other: AuthenticatedUser = { ...user, userId: `${user.userId}-other` };
    await ensureIdentity(other);
    const allowance = await currentAllowance(other);
    assert.equal(allowance.usedSeconds, 0, "usage must not leak across users");
    await admin.query("DELETE FROM users WHERE tenant_id = $1 AND id = $2", [other.tenantId, other.userId]);
  });
});
