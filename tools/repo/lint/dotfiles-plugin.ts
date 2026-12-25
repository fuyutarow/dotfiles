// Prohibitions that hold for this repository alone, each a rule with a name, so an override names only what it relaxes.
import { ban } from "@dotfiles/standard-presets/typescript/house-plugin.js";

export default {
  meta: { name: "dotfiles" },
  rules: {
    "no-direct-zod": ban(
      "Import `z` (and `jsonOf` for JSON text) from `@dotfiles/hooks/zod.ts`, the repo's one zod: hooks run before `bun install`, so zod ships as a generated bundle and every file uses that same copy.",
      ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration)[source.value='zod']",
      ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration)[source.value=/^zod\\//]",
    ),
    "no-direct-neverthrow": ban(
      "neverthrow is retired: import Result from `@dotfiles/shared/src/result.ts` (better-result from the committed bundle) — Result.try / Result.tryPromise with catch, Result.ok / Result.err.",
      ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration)[source.value='neverthrow']",
    ),
    "no-direct-better-result": ban(
      "Import Result from `@dotfiles/shared/src/result.ts`, the repo's one better-result: hooks run before `bun install`, so it ships in the committed bundle and every file uses that same copy.",
      ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration)[source.value='better-result']",
    ),
    // A copy of a fact goes stale on its own: eleven readers of the kernel name each decided "is this WSL?" and all of them took a
    // container on the WSL kernel for a distribution (2026-11-22).
    "ask-is-wsl-distro": ban(
      "Ask isWslDistro() (tools/shared/src/wsl.ts) whether this is WSL: the kernel name alone also matches a container running on the WSL kernel.",
      "Literal[regex.pattern=/microsoft/i]",
      "CallExpression[callee.property.name='includes'] > Literal[value=/^microsoft$/i]",
    ),
    // The same climb as a relative import, in a path built by hand.
    "no-climbing-path": ban(
      'A path that climbs breaks silently when a file moves: write join(REPO_ROOT, "tools/…") with REPO_ROOT from `@dotfiles/shared/src/repo-root.ts`; inside a skill, import.meta.resolve("#scripts/…"); for the parent of a runtime path, dirname(path).',
      "CallExpression:matches([callee.name=/^(join|resolve)$/], [callee.property.name=/^(join|resolve)$/]) > Literal.arguments[value=/(^|\\/)\\.\\.(\\/|$)/]",
      "NewExpression[callee.name='URL'] > Literal.arguments[value=/^\\.\\.\\//]",
    ),
  },
};
