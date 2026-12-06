/**
 * Module hooks for the vNext shadow (Phase 3A). Two jobs, nothing else:
 *  1. resolve: an extensionless relative import inside the app (`"./accountContext"`) becomes `.ts` or
 *     `/index.ts`; a bare package import (`"pg"`, `"@anthropic-ai/bedrock-sdk"`) is resolved from the app's
 *     installed node_modules (VNEXT_NODE_MODULES_FROM; default: this checkout's apps/web, else a sibling checkout's), because vnext/
 *     installs nothing of its own. No new package can enter this way: only what the app already has resolves.
 *  2. load: .ts files are transpiled with the repo's TypeScript (type-only imports elided, nothing else
 *     changed). vnext/'s own files are erasable syntax and could run natively; one path for all is simpler.
 * Nothing here reads secrets, touches the network or writes files.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
/**
 * Where bare specifiers resolve from: this checkout's own apps/web when it is installed (a fresh clone after
 * `pnpm install`), otherwise a sibling checkout named xaviour-email (a worktree that installs nothing of its own).
 * Why: the sibling-only default made the shadow tests unrunnable in any clone outside the owner's folder layout.
 */
const ownApp = path.join(repoRoot, "apps", "web");
const modulesFrom = process.env.VNEXT_NODE_MODULES_FROM ?? (existsSync(path.join(ownApp, "node_modules", "typescript")) ? ownApp : path.resolve(repoRoot, "..", "xaviour-email", "apps", "web"));
const requireFromApp = createRequire(path.join(modulesFrom, "package.json"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ts = requireFromApp("typescript") as typeof import("typescript");

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

type Resolve = (specifier: string, context: { parentURL?: string; conditions: string[]; importAttributes: Record<string, string> }, next: Resolve) => Promise<{ url: string; format?: string; shortCircuit?: boolean }> | { url: string; format?: string; shortCircuit?: boolean };
type Load = (url: string, context: { format?: string | null; importAttributes: Record<string, string> }, next: Load) => Promise<{ format: string; source?: string | Uint8Array; shortCircuit?: boolean }>;

export const resolve: Resolve = async (specifier, context, next) => {
  const parent = context.parentURL;
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && parent?.startsWith("file:")) {
    const base = path.resolve(path.dirname(fileURLToPath(parent)), specifier);
    if (!path.extname(base) || !isFile(base)) {
      for (const candidate of [`${base}.ts`, path.join(base, "index.ts"), `${base}.js`, path.join(base, "index.js")]) {
        if (isFile(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return next(specifier, context, next);
  }
  // Bare specifier imported by SOURCE (vnext/ or the app's own files), not by an installed package: resolve it from
  // the app's installed packages. A package's own imports keep normal resolution (pnpm nests dependencies).
  const fromSource = !parent || (parent.startsWith("file:") && !fileURLToPath(parent).includes(`${path.sep}node_modules${path.sep}`));
  if (fromSource && !specifier.startsWith("node:") && !specifier.startsWith("file:") && !path.isAbsolute(specifier) && !/^[a-z]+:/.test(specifier)) {
    try {
      return await next(specifier, { ...context, parentURL: pathToFileURL(path.join(modulesFrom, "package.json")).href }, next);
    } catch {
      return next(specifier, context, next);
    }
  }
  return next(specifier, context, next);
};

export const load: Load = async (url, context, next) => {
  if (url.startsWith("file:") && url.endsWith(".ts")) {
    const file = fileURLToPath(url);
    if (!existsSync(file)) return next(url, context, next);
    const source = readFileSync(file, "utf8");
    const out = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, verbatimModuleSyntax: false, importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove, sourceMap: false, inlineSourceMap: true },
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  }
  return next(url, context, next);
};
