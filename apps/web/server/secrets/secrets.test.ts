/**
 * Secret-provider tests: AWS provider field mapping and failure taxonomy,
 * fail-closed provider selection, and the production/dev signing-key
 * separation (production signing root = dedicated secret, never the KEK; a
 * missing secret is a hard startup error, never a silent fallback).
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import {
  AwsSecretsManagerProvider,
  SecretsUnavailableError,
  type SecretsSendClient,
} from "./AwsSecretsManagerProvider";
import { getSecretProvider, injectSecretProviderForTests } from "./index";
import type { SecretKey, SecretProvider } from "./SecretProvider";
import { deriveSigningKey, injectKekForTests } from "../crypto";
import { ReconnectRequiredError } from "../vault";

const DOC = {
  google_oauth_client_id: "client-id",
  google_oauth_client_secret: "client-secret",
  token_signing_secret: randomBytes(48).toString("base64"),
};

const okClient: SecretsSendClient = {
  async send() {
    return { SecretString: JSON.stringify(DOC) };
  },
};

const failingClient = (name: string): SecretsSendClient => ({
  async send() {
    throw Object.assign(new Error(name), { name });
  },
});

/** In-memory provider for the signing-separation tests. */
const memoryProvider = (doc: Partial<Record<SecretKey, string>>): SecretProvider => ({
  async get(key) {
    return doc[key] ?? null;
  },
  async set() {},
});

afterEach(() => {
  delete process.env.XAVIOUR_SECRETS;
  delete process.env.XAVIOUR_APP_SECRET_ID;
  // Reset the crypto module's cached signing material between tests.
  injectKekForTests(randomBytes(32));
});

/** Two secrets, routed by id: the runtime document and the dedicated OpenAI secret. */
const twoSecretClient = (openai: string | undefined, doc: Record<string, string> = DOC): SecretsSendClient => ({
  async send(command) {
    const id = (command.input as { SecretId?: string }).SecretId;
    if (id === "xaviour/prod/openai") return { SecretString: openai };
    return { SecretString: JSON.stringify(doc) };
  },
});

describe("AwsSecretsManagerProvider — dedicated OpenAI secret (2026-09-25)", () => {
  it("reads the dedicated Fish secret the same way, and only when its id is configured", async () => {
    const client: SecretsSendClient = {
      async send(command) {
        const id = (command.input as { SecretId?: string }).SecretId;
        if (id === "xaviour/prod/fish") return { SecretString: "fish-key\n" };
        return { SecretString: JSON.stringify(DOC) };
      },
    };
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", client, null, "xaviour/prod/fish");
    assert.equal(await p.get("fish_api_key"), "fish-key");
    const without = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", client, null, null);
    assert.equal(await without.get("fish_api_key"), null);
  });

  it("falls back to the dedicated secret when the runtime document has no openai_api_key (bare string)", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", twoSecretClient("sk-plain\n"), "xaviour/prod/openai");
    assert.equal(await p.get("openai_api_key"), "sk-plain");
    assert.equal(await p.get("openai_api_key"), "sk-plain", "cached: same answer, no second shape");
  });
  it("accepts a JSON-shaped dedicated secret", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", twoSecretClient(JSON.stringify({ OPENAI_API_KEY: "sk-json" })), "xaviour/prod/openai");
    assert.equal(await p.get("openai_api_key"), "sk-json");
  });
  it("the runtime document wins when it does carry the field (rotation into the document needs no deploy)", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", twoSecretClient("sk-plain", { ...DOC, openai_api_key: "sk-doc" }), "xaviour/prod/openai");
    assert.equal(await p.get("openai_api_key"), "sk-doc");
  });
  it("without a dedicated secret id the absent field stays null (precise config error upstream)", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", twoSecretClient("sk-plain"), null);
    assert.equal(await p.get("openai_api_key"), null);
  });
  it("an empty dedicated secret is null, never an empty credential", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", twoSecretClient("   "), "xaviour/prod/openai");
    assert.equal(await p.get("openai_api_key"), null);
  });
});

describe("AwsSecretsManagerProvider", () => {
  it("maps logical keys to fields of the app runtime secret", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", okClient);
    assert.equal(await p.get("google_oauth_client_id"), "client-id");
    assert.equal(await p.get("token_signing_secret"), DOC.token_signing_secret);
    assert.equal(await p.get("anthropic_api_key"), null, "absent field is null, not an error");
  });

  it("maps AWS failures to SecretsUnavailableError — a distinct type from ReconnectRequiredError", async () => {
    for (const name of ["ThrottlingException", "InternalServiceError", "AccessDeniedException", "TimeoutError"]) {
      const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", failingClient(name));
      await assert.rejects(p.get("token_signing_secret"), SecretsUnavailableError);
      await assert.rejects(p.get("token_signing_secret"), (e) => !(e instanceof ReconnectRequiredError));
    }
  });

  it("never embeds secret material in error messages", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", {
      async send() {
        return { SecretString: "not-json-" + DOC.token_signing_secret };
      },
    });
    await assert.rejects(p.get("token_signing_secret"), (e: Error) => {
      assert.ok(!e.message.includes(DOC.token_signing_secret), "payload leaked into the error message");
      return true;
    });
  });

  it("is read-only — production secrets rotate out of band, never from the app", async () => {
    const p = new AwsSecretsManagerProvider("xaviour/prod/app/runtime", okClient);
    await assert.rejects(p.set(), /read-only/);
  });

  it("refuses to construct without a secret id (fail closed, no guessed default)", () => {
    assert.throws(() => new AwsSecretsManagerProvider(undefined, okClient), /XAVIOUR_APP_SECRET_ID/);
  });
});

describe("provider selection", () => {
  it("XAVIOUR_SECRETS=aws selects the AWS provider (given a secret id)", () => {
    process.env.XAVIOUR_SECRETS = "aws";
    process.env.XAVIOUR_APP_SECRET_ID = "xaviour/prod/app/runtime";
    injectSecretProviderForTests(null as unknown as SecretProvider); // clear the singleton
    assert.ok(getSecretProvider() instanceof AwsSecretsManagerProvider);
  });

  it("an unknown source fails closed — no silent fallback to 1Password", () => {
    process.env.XAVIOUR_SECRETS = "vault9000";
    injectSecretProviderForTests(null as unknown as SecretProvider);
    assert.throws(() => getSecretProvider(), /Refusing to guess/);
  });

  it("aws mode without a secret id fails at construction, not at first request", () => {
    process.env.XAVIOUR_SECRETS = "aws";
    delete process.env.XAVIOUR_APP_SECRET_ID;
    injectSecretProviderForTests(null as unknown as SecretProvider);
    assert.throws(() => getSecretProvider(), /XAVIOUR_APP_SECRET_ID/);
  });
});

describe("signing-key separation", () => {
  it("production derives signing keys from the dedicated secret, NOT the KEK", async () => {
    const kek = randomBytes(32);
    injectKekForTests(kek);
    const devKey = await deriveSigningKey("oauth-state"); // op mode: derived from KEK

    process.env.XAVIOUR_SECRETS = "aws";
    injectKekForTests(kek); // same KEK available — must be ignored for signing
    injectSecretProviderForTests(memoryProvider({ token_signing_secret: DOC.token_signing_secret }));
    const prodKey = await deriveSigningKey("oauth-state");

    assert.notDeepEqual(prodKey, devKey, "production signing key must not be derivable from the KEK");
    assert.equal(prodKey.length, 32);
  });

  it("production with no signing secret is a hard error — never a silent KEK fallback", async () => {
    process.env.XAVIOUR_SECRETS = "aws";
    injectKekForTests(randomBytes(32)); // KEK present and must NOT be used
    injectSecretProviderForTests(memoryProvider({}));
    await assert.rejects(deriveSigningKey("oauth-state"), /token_signing_secret missing/);
  });

  it("production rejects weak signing material (<32 bytes)", async () => {
    process.env.XAVIOUR_SECRETS = "aws";
    injectKekForTests(randomBytes(32));
    injectSecretProviderForTests(memoryProvider({ token_signing_secret: Buffer.from("short").toString("base64") }));
    await assert.rejects(deriveSigningKey("oauth-state"), /at least 32 bytes/);
  });

  it("development still derives from the single local KEK (one secret on localhost)", async () => {
    const kek = randomBytes(32);
    injectKekForTests(kek);
    const a = await deriveSigningKey("dev-session");
    const b = await deriveSigningKey("dev-session");
    assert.deepEqual(a, b, "deterministic per purpose");
    assert.notDeepEqual(a, await deriveSigningKey("oauth-state"), "distinct per purpose");
  });
});
