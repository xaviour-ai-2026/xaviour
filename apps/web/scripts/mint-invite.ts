/**
 * Founder tooling: mint a production invite link.
 *
 *   XAVIOUR_SECRETS=aws XAVIOUR_APP_SECRET_ID=<your-runtime-secret-id> \
 *     AWS_PROFILE=<your-profile> AWS_REGION=eu-west-1 \
 *     node --import ./scripts/register-ts.mjs scripts/mint-invite.ts <tenantId> <userId> [ttl-days]
 *
 * Prints ONE line: the invite URL. The signing secret is read from Secrets
 * Manager in memory and never printed or written anywhere. Works locally too
 * (no XAVIOUR_SECRETS) for dev invites signed with the local KEK.
 */
import { mintInviteToken } from "../server/identity/prodSession";

const [tenantId, userId, ttlDays] = process.argv.slice(2);
if (!tenantId || !userId) {
  console.error("usage: mint-invite.ts <tenantId> <userId> [ttl-days]");
  process.exit(2);
}
const base = process.env.XAVIOUR_APP_BASE_URL ?? "https://app.xaviour.ai";
const ttlMs = ttlDays ? Number(ttlDays) * 24 * 60 * 60 * 1000 : undefined;

mintInviteToken(tenantId, userId, ttlMs).then((token) => {
  console.log(`${base}/api/auth/invite?token=${encodeURIComponent(token)}`);
});
