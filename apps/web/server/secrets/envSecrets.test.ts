/**
 * Environment secret provider (XAVIOUR_SECRETS=env): the key-to-variable mapping, blank-as-missing, read-only,
 * selection through getSecretProvider, and the refusal to run in a deployed environment unless explicitly allowed.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { ENV_VAR_OF, EnvSecretProvider } from "./EnvSecretProvider";
import { getSecretProvider, injectSecretProviderForTests, usesAwsSecrets } from "./index";
import type { SecretKey, SecretProvider } from "./SecretProvider";
import { deriveSigningKey, injectKekForTests } from "../crypto";

const TOUCHED = ["XAVIOUR_SECRETS", "XAVIOUR_ENV", "XAVIOUR_DB_HOST", "XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED", "XAVIOUR_TOKEN_KEK"];

afterEach(() => {
  for (const name of TOUCHED) delete process.env[name];
  injectSecretProviderForTests(null as unknown as SecretProvider); // clear the singleton
  injectKekForTests(randomBytes(32));
});

describe("EnvSecretProvider", () => {
  it("serves every logical key from its own variable", async () => {
    const env: Record<string, string> = {};
    for (const [key, variable] of Object.entries(ENV_VAR_OF)) env[variable] = `value-of-${key}`;
    const p = new EnvSecretProvider(env);
    for (const key of Object.keys(ENV_VAR_OF) as SecretKey[]) assert.equal(await p.get(key), `value-of-${key}`);
    assert.equal(new Set(Object.values(ENV_VAR_OF)).size, Object.keys(ENV_VAR_OF).length, "no two keys share a variable");
  });

  it("an unset or blank variable is a missing secret (null), and values are trimmed", async () => {
    const p = new EnvSecretProvider({ XAVIOUR_GOOGLE_OAUTH_CLIENT_ID: "   ", ANTHROPIC_API_KEY: "  key-with-spaces \n" });
    assert.equal(await p.get("google_oauth_client_id"), null);
    assert.equal(await p.get("google_oauth_client_secret"), null);
    assert.equal(await p.get("anthropic_api_key"), "key-with-spaces");
  });

  it("is read-only, and the error names the variable to edit but never a value", async () => {
    const p = new EnvSecretProvider({ XAVIOUR_TOKEN_KEK: "do-not-print-me" });
    await assert.rejects(p.set("token_kek", "replacement-value"), (e: Error) => /read-only/.test(e.message) && /XAVIOUR_TOKEN_KEK/.test(e.message) && !/do-not-print-me|replacement-value/.test(e.message));
  });
});

describe("EnvSecretProvider refuses a deployed environment", () => {
  it("accepts the local environment names", () => {
    for (const name of [undefined, "", "local", "test", "development"]) {
      assert.doesNotThrow(() => new EnvSecretProvider({ XAVIOUR_ENV: name }), `XAVIOUR_ENV=${String(name)}`);
    }
  });

  it("refuses production and any other deployed name", () => {
    for (const name of ["production", "prod", "staging", "dev"]) {
      assert.throws(() => new EnvSecretProvider({ XAVIOUR_ENV: name }), /looks deployed/, `XAVIOUR_ENV=${name}`);
    }
  });

  it("refuses when a deployed database is configured, whatever the environment name", () => {
    assert.throws(() => new EnvSecretProvider({ XAVIOUR_DB_HOST: "db.internal.example" }), /looks deployed/);
  });

  it("only the exact opt-in value lifts the refusal", () => {
    assert.throws(() => new EnvSecretProvider({ XAVIOUR_ENV: "production", XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED: "true" }), /looks deployed/);
    assert.doesNotThrow(() => new EnvSecretProvider({ XAVIOUR_ENV: "production", XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED: "yes" }));
  });
});

describe("provider selection with XAVIOUR_SECRETS=env", () => {
  it("selects the environment provider, and is not the AWS (production) mode", () => {
    process.env.XAVIOUR_SECRETS = "env";
    injectSecretProviderForTests(null as unknown as SecretProvider);
    assert.ok(getSecretProvider() instanceof EnvSecretProvider);
    assert.equal(usesAwsSecrets(), false);
  });

  it("a deployed process fails when the provider is first asked for, not on a later secret read", () => {
    process.env.XAVIOUR_SECRETS = "env";
    process.env.XAVIOUR_ENV = "production";
    injectSecretProviderForTests(null as unknown as SecretProvider);
    assert.throws(() => getSecretProvider(), /looks deployed/);
  });

  it("the token key from the environment drives local signing, deterministically", async () => {
    process.env.XAVIOUR_SECRETS = "env";
    process.env.XAVIOUR_TOKEN_KEK = randomBytes(32).toString("base64");
    injectSecretProviderForTests(null as unknown as SecretProvider);
    const provider = getSecretProvider();
    const kek = Buffer.from((await provider.get("token_kek"))!, "base64");
    assert.equal(kek.length, 32);
    injectKekForTests(kek);
    assert.deepEqual(await deriveSigningKey("dev-session"), await deriveSigningKey("dev-session"));
  });
});
