export {};
/** Smoke test: the app's read-only modules and its installed packages resolve through the hooks. No network, no secrets. */
const g = await import("../../apps/web/server/google/gmail.ts");
const a = await import("../../apps/web/server/google/accountContext.ts");
const b = await import("../../apps/web/server/ai/budget.ts");
const i = await import("../../apps/web/server/pipeline/indexer.ts");
const pg = await import("pg");
const sdk = await import("@anthropic-ai/bedrock-sdk");
console.log(JSON.stringify({ gmail: Object.keys(g).length, accountContext: Object.keys(a), budget: Object.keys(b), classifyMetadata: typeof i.classifyMetadata, pgPool: typeof pg.default.Pool, bedrock: typeof sdk.AnthropicBedrock }));
