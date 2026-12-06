// Registers the .ts extension-resolution hook for `node --test` runs.
// Source files use bundler-style extensionless relative imports ("./budget");
// Node's ESM loader requires extensions, so this appends ".ts" when the bare
// specifier fails. Type stripping itself is native in Node ≥ 23.
// Usage: node --import ./scripts/register-ts.mjs --test <files>
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        // "./budget" → "./budget.ts"; "../secrets" (a folder) → "../secrets/index.ts".
        try { return next(`${specifier}.ts`, context); } catch { return next(`${specifier}/index.ts`, context); }
      }
      throw err;
    }
  },
});
