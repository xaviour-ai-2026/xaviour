/**
 * Node loader registration for the vNext shadow (Phase 3A).
 * Why: vnext/ is deliberately outside the pnpm workspace and has no node_modules. The app's modules it is
 * allowed to import read-only (Gmail reads, vault, token broker, db) use extensionless relative imports and
 * TypeScript syntax that Node's built-in type stripping does not resolve or erase. This registers hooks.ts,
 * which resolves those imports and transpiles .ts files with the repo's own TypeScript compiler.
 * Usage: node --import ./vnext/tools/register.ts <script.ts>
 */
import { register } from "node:module";

register("./hooks.ts", import.meta.url);
