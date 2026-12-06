/**
 * SecretProvider backed by AWS Secrets Manager — the PRODUCTION provider.
 *
 * All logical keys resolve to fields of ONE JSON secret (the app runtime
 * secret `xaviour/<env>/app/runtime` the security stack deploys, KMS-encrypted
 * and readable only by the app task role). Values are written out of band by
 * the founder — this provider is deliberately READ-ONLY: a running task must
 * never be able to rotate its own credentials.
 *
 * Failure taxonomy: an AWS/network failure throws SecretsUnavailableError
 * (temporary infrastructure problem — NEVER a signal to reconnect Google);
 * a key that simply is not present in the secret returns null, so callers can
 * raise their own precise configuration errors. Error messages never carry
 * secret values.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { SecretKey, SecretProvider } from "./SecretProvider";

/** Secrets Manager could not serve the request — infrastructure, retry later. */
export class SecretsUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Secret store temporarily unavailable.");
    this.name = "SecretsUnavailableError";
    this.cause = cause;
  }
}

/** Logical key → field name inside the app runtime secret's JSON document. */
const FIELD_OF: Record<SecretKey, string> = {
  google_oauth_client_id: "google_oauth_client_id",
  google_oauth_client_secret: "google_oauth_client_secret",
  token_kek: "token_kek", // unused in production (KMS wraps DEKs) but mapped, not surprising
  anthropic_api_key: "anthropic_api_key",
  openai_api_key: "openai_api_key",
  fish_api_key: "fish_api_key",
  token_signing_secret: "token_signing_secret",
  access_password: "access_password",
  invited_emails: "invited_emails",
};

/** The subset of SecretsManagerClient this provider uses — the seam for tests. */
export interface SecretsSendClient {
  send(command: GetSecretValueCommand): Promise<{ SecretString?: string }>;
}

export class AwsSecretsManagerProvider implements SecretProvider {
  private readonly client: SecretsSendClient;
  private readonly secretId: string;
  /**
   * Production keeps the OpenAI credential in its OWN secret (`xaviour/<env>/openai`,
   * task-role readable, "transcription only") rather than as a field of the runtime
   * document, which is write-only for everyone and cannot be amended in place.
   * Consulted only when the runtime document has no `openai_api_key` field, so a
   * future rotation INTO the document wins without a deploy.
   */
  private readonly openaiSecretId: string | null;
  /** Same pattern for Fish Audio: its own secret (`xaviour/<env>/fish`), id from XAVIOUR_FISH_SECRET_ID. */
  private readonly fishSecretId: string | null;
  /** Dedicated-secret values, cached per process. Memory only. */
  private readonly dedicated = new Map<string, string | null>();
  /** The parsed JSON document, fetched once per process. Memory only. */
  private document: Record<string, unknown> | null = null;

  constructor(secretId?: string, client?: SecretsSendClient, openaiSecretId?: string | null, fishSecretId?: string | null) {
    this.openaiSecretId = openaiSecretId === undefined ? (process.env.XAVIOUR_OPENAI_SECRET_ID?.trim() || null) : openaiSecretId;
    this.fishSecretId = fishSecretId === undefined ? (process.env.XAVIOUR_FISH_SECRET_ID?.trim() || null) : fishSecretId;
    const id = secretId ?? process.env.XAVIOUR_APP_SECRET_ID;
    if (!id) {
      throw new Error(
        "AwsSecretsManagerProvider needs the app runtime secret id — set XAVIOUR_APP_SECRET_ID " +
          "(e.g. xaviour/prod/app/runtime) in the task definition.",
      );
    }
    this.secretId = id;
    // Region/credentials come from the task role's standard AWS environment.
    this.client = client ?? new SecretsManagerClient({});
  }

  private async load(): Promise<Record<string, unknown>> {
    if (this.document) return this.document;
    let raw: string | undefined;
    try {
      const out = await this.client.send(new GetSecretValueCommand({ SecretId: this.secretId }));
      raw = out.SecretString;
    } catch (e) {
      throw new SecretsUnavailableError(e);
    }
    if (!raw) throw new SecretsUnavailableError();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Deliberately no snippet of the payload — it is secret material.
      throw new Error(`App runtime secret ${this.secretId} is not a JSON object.`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`App runtime secret ${this.secretId} is not a JSON object.`);
    }
    this.document = parsed as Record<string, unknown>;
    return this.document;
  }

  async get(key: SecretKey): Promise<string | null> {
    const doc = await this.load();
    const value = doc[FIELD_OF[key]];
    if (typeof value === "string" && value !== "") return value;
    if (key === "openai_api_key" && this.openaiSecretId) return this.loadDedicated(this.openaiSecretId, ["openai_api_key", "OPENAI_API_KEY", "api_key", "key"]);
    if (key === "fish_api_key" && this.fishSecretId) return this.loadDedicated(this.fishSecretId, ["fish_api_key", "FISH_API_KEY", "api_key", "key"]);
    return null;
  }

  /**
   * A dedicated single-credential secret (OpenAI, Fish). Accepts either the bare key as
   * the secret string or a JSON object carrying it under one of `fields`, because the
   * value is seeded by hand and both shapes are reasonable. Cached per process like the
   * document. Never logged, never part of an error message.
   */
  private async loadDedicated(secretId: string, fields: string[]): Promise<string | null> {
    if (this.dedicated.has(secretId)) return this.dedicated.get(secretId) ?? null;
    let raw: string | undefined;
    try {
      const out = await this.client.send(new GetSecretValueCommand({ SecretId: secretId }));
      raw = out.SecretString;
    } catch (e) {
      throw new SecretsUnavailableError(e);
    }
    const trimmed = raw?.trim() ?? "";
    let value: string | null = null;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        for (const field of fields) {
          const v = parsed[field];
          if (typeof v === "string" && v.trim() !== "") { value = v.trim(); break; }
        }
      } catch {
        value = null;
      }
    } else if (trimmed !== "") {
      value = trimmed;
    }
    this.dedicated.set(secretId, value);
    return value;
  }

  /**
   * Read one JSON field of a DIFFERENT secret (the app's NOBYPASSRLS database
   * login lives in its own secret, fenced separately from app config). Kept
   * here so Secrets Manager calls stay in this module. Not cached: pg calls
   * this once per new connection, and a rotated password should take effect
   * on the next connection, not the next deploy.
   */
  async readJsonField(secretId: string, field: string): Promise<string | null> {
    let raw: string | undefined;
    try {
      const out = await this.client.send(new GetSecretValueCommand({ SecretId: secretId }));
      raw = out.SecretString;
    } catch (e) {
      throw new SecretsUnavailableError(e);
    }
    if (!raw) throw new SecretsUnavailableError();
    try {
      const value = (JSON.parse(raw) as Record<string, unknown>)[field];
      return typeof value === "string" && value !== "" ? value : null;
    } catch {
      throw new Error(`Secret ${secretId} is not a JSON object.`);
    }
  }

  async set(): Promise<void> {
    throw new Error(
      "The AWS secret provider is read-only: production secrets are rotated out of band, never by the app.",
    );
  }
}
