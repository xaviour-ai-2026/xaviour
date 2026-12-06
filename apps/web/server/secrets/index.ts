/**
 * The only place the backend knows WHICH secret store it runs on.
 * XAVIOUR_SECRETS=aws  → AWS Secrets Manager (production Fargate)
 * XAVIOUR_SECRETS=op   → 1Password CLI (local development; also the default)
 * XAVIOUR_SECRETS=env  → plain environment variables, e.g. from .env.local (self-hosting on your own machine)
 * Anything else fails closed — production must never silently fall back to a
 * developer machine's secret store, so the value is validated, never guessed.
 */
import type { SecretProvider } from "./SecretProvider";
import { AwsSecretsManagerProvider } from "./AwsSecretsManagerProvider";
import { EnvSecretProvider } from "./EnvSecretProvider";
import { OnePasswordSecretProvider } from "./OnePasswordSecretProvider";

export type { SecretKey, SecretProvider } from "./SecretProvider";
export { SecretsUnavailableError } from "./AwsSecretsManagerProvider";

let instance: SecretProvider | null = null;

/** Test seam: swap in an in-memory provider (never used outside node:test). */
export function injectSecretProviderForTests(p: SecretProvider): void {
  instance = p;
}

/** True when this process is configured for the AWS (production) secret store. */
export function usesAwsSecrets(): boolean {
  return (process.env.XAVIOUR_SECRETS ?? "op") === "aws";
}

export function getSecretProvider(): SecretProvider {
  if (!instance) {
    const source = process.env.XAVIOUR_SECRETS ?? "op";
    if (source === "aws") {
      instance = new AwsSecretsManagerProvider();
    } else if (source === "op") {
      instance = new OnePasswordSecretProvider();
    } else if (source === "env") {
      instance = new EnvSecretProvider();
    } else {
      throw new Error(`Unknown secrets source "${source}" — expected "aws", "op" or "env". Refusing to guess.`);
    }
  }
  return instance;
}
