/**
 * Thin secret-store abstraction. Business logic only ever sees logical keys;
 * where the value physically lives (1Password now, AWS Secrets Manager later)
 * is an implementation detail swapped in secrets/index.ts.
 *
 * Rule (playbook): secret VALUES never touch disk or logs. They travel
 * process-memory → HTTPS call and nowhere else.
 *
 * Phase 1: `google_oauth_client_id`/`google_oauth_client_secret` resolve to the
 * DEV or PROD OAuth client depending on XAVIOUR_ENV (see OnePasswordSecretProvider);
 * `token_kek` is the local key-encryption key for the token vault's envelope
 * encryption (replaced by AWS KMS in Phase 5 behind KeyEncryptionService).
 */

export type SecretKey =
  | "google_oauth_client_id"
  | "google_oauth_client_secret"
  | "token_kek"
  | "anthropic_api_key"
  /** OpenAI key — transcription and the default voice (gpt-transcribe, gpt-4o-mini-tts). */
  | "openai_api_key"
  /** Fish Audio key — evaluation TTS provider only; never the default until decided. */
  | "fish_api_key"
  /**
   * Dedicated high-entropy signing material for OAuth state / session tokens.
   * A SEPARATE security domain from the token-vault KEK/KMS key: compromise of
   * signing material must never expose refresh-token encryption, and vice
   * versa. Production requires it; development derives from token_kek instead.
   */
  | "token_signing_secret"
  /** Temporary pre-launch gate password for app.xaviour.ai (outer gate only). */
  | "access_password"
  /** JSON array of invited (allowlisted) Google emails — the Early Access gate list. */
  | "invited_emails";

export interface SecretProvider {
  /** Returns the secret value, or null if it does not exist yet. */
  get(key: SecretKey): Promise<string | null>;
  /** Writes/overwrites the secret in the secure store (never a local file). */
  set(key: SecretKey, value: string): Promise<void>;
}
