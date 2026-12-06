/*
 * The co-tenant: an unrelated workload that shares the AWS account this platform deploys into.
 * The guardrails (config/guardrails.ts) refuse to touch it, so they must know its region, how its
 * resources are named and which global resource ids belong to it. Those facts identify someone
 * else's system, so they are NOT in source: they are read from a private JSON file
 * (config/cotenant.private.json, kept out of any public copy). Without that file the placeholder
 * values in config/cotenant.example.json are used, which is the right behaviour for an account
 * that has no co-tenant: the guard then only refuses names nobody uses.
 * XAVIOUR_COTENANT_CONFIG may point at a different file.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface CoTenant {
  /** Display name used in error messages. */
  readonly name: string;
  /** Its home region: forbidden for every stack of this app. */
  readonly region: string;
  /** Regular-expression source (case-insensitive) matching its resource names. */
  readonly resourceNamePattern: string;
  /** Regular-expression source (case-insensitive) matching its public domain, which the name pattern may miss. */
  readonly domainPattern: string;
  /** Its public domain, for messages and tests. */
  readonly domain: string;
  /** A typical resource name and deploy-role name of its own: used by tests to prove the guard fires. */
  readonly exampleResourceName: string;
  readonly exampleRoleName: string;
  /** Ids of its GLOBAL resources (no region, so only an id match can catch them). */
  readonly globalResourceIds: ReadonlyArray<{ readonly id: string; readonly what: string }>;
}

/** Walks up from the compiled file to the package root (the folder holding package.json), so dist/ and source agree. */
function packageRoot(): string {
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, "package.json"))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error("platform package root not found");
    dir = up;
  }
  return dir;
}

/** Picks the private file when present, else the placeholder twin; an explicit path must exist. */
function configPath(): string {
  const explicit = process.env.XAVIOUR_COTENANT_CONFIG?.trim();
  if (explicit) return explicit;
  const dir = path.join(packageRoot(), "config");
  const privateFile = path.join(dir, "cotenant.private.json");
  return fs.existsSync(privateFile) ? privateFile : path.join(dir, "cotenant.example.json");
}

/** Reads and checks the file: a guard built from a half-filled file would silently guard nothing. */
function load(): CoTenant {
  const file = configPath();
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CoTenant>;
  for (const key of ["name", "region", "resourceNamePattern", "domainPattern", "domain", "exampleResourceName", "exampleRoleName"] as const) {
    if (typeof raw[key] !== "string" || raw[key] === "") throw new Error(`${file}: "${key}" must be a non-empty string`);
  }
  if (!Array.isArray(raw.globalResourceIds)) throw new Error(`${file}: "globalResourceIds" must be a list`);
  return raw as CoTenant;
}

export const COTENANT: CoTenant = load();
