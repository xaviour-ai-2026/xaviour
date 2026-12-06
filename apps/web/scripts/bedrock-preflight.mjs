// Free Bedrock control-plane preflight — proves the app can authenticate via
// the normal AWS SDK credential chain (the operator's `aws login` session) and
// see the inference profiles in eu-west-1. Costs nothing: ListFoundationModels /
// ListInferenceProfiles are control-plane calls, not inference.
// Prints identity metadata only — never credential values.
// Run: node scripts/bedrock-preflight.mjs
import { createRequire } from "node:module";

// pnpm keeps transitive deps un-hoisted: resolve them from bedrock-sdk's own tree.
const req = createRequire(createRequire(import.meta.url).resolve("@anthropic-ai/bedrock-sdk"));
const { fromNodeProviderChain } = req("@aws-sdk/credential-providers");
const { SignatureV4 } = req("@smithy/signature-v4");
const { Sha256 } = req("@aws-crypto/sha256-js");
const { HttpRequest } = req("@smithy/protocol-http");

const region = process.env.AWS_REGION ?? "eu-west-1";
const wanted = ["eu.anthropic.claude-sonnet-5", "eu.anthropic.claude-opus-5"];

const creds = await fromNodeProviderChain({ profile: process.env.AWS_PROFILE })();
// Metadata only. `expiration` present ⇒ temporary session credentials.
console.log(`credential chain: ok · temporary=${Boolean(creds.expiration)} · expires=${creds.expiration?.toISOString() ?? "n/a"} · source=${creds.$source ? Object.keys(creds.$source).join(",") : "unknown"}`);

const signer = new SignatureV4({ credentials: creds, region, service: "bedrock", sha256: Sha256 });
async function get(path, query) {
  const host = `bedrock.${region}.amazonaws.com`;
  const signed = await signer.sign(new HttpRequest({ method: "GET", protocol: "https:", hostname: host, path, query, headers: { host } }));
  const qs = new URLSearchParams(signed.query ?? {}).toString();
  const res = await fetch(`https://${host}${signed.path}${qs ? `?${qs}` : ""}`, { method: "GET", headers: signed.headers });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const profiles = await get("/inference-profiles", { maxResults: "1000" });
const ids = new Set(profiles.inferenceProfileSummaries.map((p) => p.inferenceProfileId));
console.log(`region=${region} · inference profiles visible=${ids.size}`);
for (const id of wanted) console.log(`  ${ids.has(id) ? "✅" : "❌"} ${id}`);
if (!wanted.every((id) => ids.has(id))) process.exit(1);
