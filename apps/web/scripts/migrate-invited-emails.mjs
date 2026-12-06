/**
 * ONE-OFF: move the Early Access allowlist out of the runtime secret into the
 * dedicated SSM parameter. Runs ONLY as an ECS task under the temporary
 * allowlist-migration role, which may read exactly the runtime secret and
 * write exactly the parameter — and nothing else (no PutSecretValue).
 *
 *   XAVIOUR_APP_SECRET_ID           the runtime secret (read-only here)
 *   XAVIOUR_INVITED_EMAILS_PARAM    the SSM parameter to write
 *
 * Reads inside AWS, extracts only `invited_emails`, lowercases, de-duplicates,
 * writes the list. Logs counts and outcome only — never an address, never any
 * other secret field. The legacy field in the secret is left untouched.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url); // NODE_PATH covers CJS, not ESM
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
const { SSMClient, PutParameterCommand } = require("@aws-sdk/client-ssm");

const need = (k) => {
  const v = process.env[k];
  if (!v) { console.error(`missing required env ${k}`); process.exit(2); }
  return v;
};
const secretId = need("XAVIOUR_APP_SECRET_ID");
const paramName = need("XAVIOUR_INVITED_EMAILS_PARAM");

let raw;
try {
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }));
  raw = JSON.parse(out.SecretString ?? "{}").invited_emails;
} catch (err) {
  console.error(`migration failed: could not read the runtime secret (${err?.name ?? "error"})`);
  process.exit(1);
}
let list;
try {
  list = typeof raw === "string" ? JSON.parse(raw) : raw;
} catch {
  list = null;
}
if (!Array.isArray(list)) {
  console.error("migration failed: invited_emails is missing or not an array");
  process.exit(1);
}
const before = list.length;
const emails = [...new Set(list.filter((e) => typeof e === "string").map((e) => e.trim().toLowerCase()).filter(Boolean))];
try {
  await new SSMClient({}).send(new PutParameterCommand({
    Name: paramName,
    Type: "String",
    Value: JSON.stringify(emails),
    Overwrite: true,
    Description: "Xaviour Early Access allowlist — JSON array of lowercase Google emails",
  }));
} catch (err) {
  console.error(`migration failed: could not write ${paramName} (${err?.name ?? "error"})`);
  process.exit(1);
}
console.log(`migration ok: ${before} entries read, ${emails.length} written to ${paramName}`);
