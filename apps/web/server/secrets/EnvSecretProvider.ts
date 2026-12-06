/**
 * SecretProvider backed by plain environment variables — for people who run Xaviour themselves and have neither
 * 1Password nor AWS Secrets Manager. Selected with XAVIOUR_SECRETS=env. The values usually come from a local
 * `.env.local` file that Next.js loads at start (see apps/web/.env.example for every name and a placeholder).
 *
 * What this store is, honestly: an environment file is readable by anyone who can read the disk or the process,
 * so it suits a machine you own. It is refused in a deployed environment (XAVIOUR_ENV names anything but a local
 * one, or a deployed database is configured) unless XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED=yes says the operator
 * chose that knowingly. Nothing is ever written back: to change a value, edit the file and restart.
 */
import type { SecretKey, SecretProvider } from "./SecretProvider";

type Env = Record<string, string | undefined>;

/** Logical key → the environment variable that carries it. Provider keys keep the names their vendors document. */
export const ENV_VAR_OF: Record<SecretKey, string> = {
  google_oauth_client_id: "XAVIOUR_GOOGLE_OAUTH_CLIENT_ID",
  google_oauth_client_secret: "XAVIOUR_GOOGLE_OAUTH_CLIENT_SECRET",
  token_kek: "XAVIOUR_TOKEN_KEK", // base64 of 32 random bytes: encrypts stored Google tokens and signs local sessions
  anthropic_api_key: "ANTHROPIC_API_KEY",
  openai_api_key: "OPENAI_API_KEY",
  fish_api_key: "FISH_API_KEY",
  token_signing_secret: "XAVIOUR_TOKEN_SIGNING_SECRET",
  access_password: "XAVIOUR_ACCESS_PASSWORD",
  invited_emails: "XAVIOUR_INVITED_EMAILS", // a JSON array of email addresses
};

/** Environment names a process on your own machine may carry: the local set of server/vnext/gate.ts plus
 *  "development", the name the OAuth configuration uses for localhost. */
const LOCAL_ENVS = new Set(["", "local", "test", "development"]);

/** True when this process looks deployed: a non-local environment name, or the deployed-database variable. */
function looksDeployed(env: Env): boolean {
  return !LOCAL_ENVS.has(env.XAVIOUR_ENV ?? "") || Boolean(env.XAVIOUR_DB_HOST);
}

export class EnvSecretProvider implements SecretProvider {
  private readonly env: Env;

  /** Fails at construction (start-up), not at first request, when used somewhere it was not meant for. */
  constructor(env: Env = process.env) {
    if (looksDeployed(env) && env.XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED !== "yes") {
      throw new Error(
        "XAVIOUR_SECRETS=env keeps secrets in plain environment variables and is meant for a machine you own. " +
          "This process looks deployed (XAVIOUR_ENV or XAVIOUR_DB_HOST). Use XAVIOUR_SECRETS=aws, or set " +
          "XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED=yes if you accept that.",
      );
    }
    this.env = env;
  }

  /** The variable's value, or null when it is unset or blank (callers raise their own precise errors). */
  async get(key: SecretKey): Promise<string | null> {
    const value = this.env[ENV_VAR_OF[key]]?.trim();
    return value ? value : null;
  }

  /** Read-only on purpose: a running server must never rewrite its own configuration file. */
  async set(key: SecretKey, _value: string): Promise<void> {
    throw new Error(`The environment secret provider is read-only: set ${ENV_VAR_OF[key]} in your env file and restart.`);
  }
}
