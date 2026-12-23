---
name: wiring-typescript-projects
description: >-
  Use to set up, migrate, audit or level a TypeScript project: workspaces, package.json, tsconfig, bunfig.toml, `bun lint`, type check, knip, import boundaries, commit gate. Exit 0 does not show that a project meets the house level. (1) Measure: compare the rules in force with a reference repository (`lint-level`) and account for each missing one before calling a setup or migration done. (2) An `off` names a wrong finding or a failure that cannot happen here; a high count is no reason, and what is left is reported as remaining work. (3) Order: every directory a real workspace package with `#src/*` and `exports`, then the ban on relative imports, then more rules. Files copied into other repositories cannot use this repository's aliases. (4) One place per fact: rules, levels and type check in bunfig.toml `[lint]`; remove the old linter's config and packages, then count. (5) Fix the cause: a cycle by moving the shared part out, never by `z.lazy`, dynamic import or a disable comment. (6) The gate lints the whole tree the commit would make. Write a gate of your own only for what types and lint cannot refuse. Not for code style (writing-typescript), task names (wiring-mise-tasks), one script (writing-bun-scripts), or repository layers (wiring-repositories).
---

# Wiring TypeScript projects

> **Version**: v2612.1.0 (2026-12-23)

A setting holds a level; a sentence does not. This page says which settings, in which order, and how to see what is
missing. It applies `base-usecase-grounding` (UGP-1 refusals as types, UGP-3 delete what nothing reaches, UGP-4 one
place per value) to a project's configuration.

## 1. Measure before saying "done"

```sh
# needs Bun >= 1.5.0; two files of the same kind
mise exec bun@1.5.0 -- lint-level <reference repo>/src/a.ts <this repo>/src/b.ts
```

Take as reference the sibling repository that enables the most rules that apply here. For each name in `missing`:
turn it on, or write the reason beside its `off`. Compare one source file and one test file. The script does not
compare options, so read `no-restricted-syntax` and `no-restricted-imports` by eye.
Then break each gate once (an `as` cast, an unused export, a type error in an unchanged importer) and see it refuse.

Reasons that hold for an `off`: every finding was wrong; the failure cannot happen on the platforms this code runs on;
another check already refuses it. Reasons that do not: many findings, a deadline, "style" without saying what it hides.
There is no `warn`: use `error` or `off`.

## 2. The standard

| Fact | Its one place | Failure it prevents |
|---|---|---|
| Bun and other tools | `mise.toml` pinned, `mise.lock` | two machines lint by different versions |
| Rules, levels, type check | `bunfig.toml` `[lint]` with `typeAware`, `typeCheck`, `denyWarnings`; own rules through `plugins = ["./…"]` | rules split over two files, each looking complete |
| Compiler strictness | `tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `noUncheckedSideEffectImports` | absent values and dead imports found at run time |
| Package borders | `workspaces` that match real directories; each package has `imports` (`#src/*`) and `exports` | `../../other/src/x.ts` reaching inside a neighbour |
| Refusals | `better-result` `TaggedError`, `ts-pattern` `.exhaustive()` | a refusal lost as an exception or a string |
| Outside values | `zod` `safeParse` where they enter | an unchecked value used as a typed one |
| Unused code | `knip`, a gate, exceptions with a reason | code and tests nobody reaches |
| Tasks | `mise/tasks/<domain>.toml`; parts are `hide = true` | nobody knows which command decides |

Run one type checker: two disagree. `typeCheck = true` is that one, unless project references or generated types need
a build of their own; then leave `typeCheck` off.
An unknown rule or key in `[lint]` exits 2, so a typo cannot switch a rule off.

Only when it applies:

- **Several packages sharing a dependency:** `workspaces.catalog` holds the version, packages say `catalog:`.
- **Layers that must not depend upward:** a declared package graph and a gate that reads it.
- **Published or generated types:** `typescript` stays as a dependency for `tsc` alone.
- **Web app:** the framework's rules, and one module per runtime that reads the environment and parses it.

Bans on `try`, `throw` and `Date` are house policy, not a TypeScript norm: use them here, do not carry them into
someone else's repository unasked.

## 3. Order

1. Pin Bun. Make `workspaces` match real directories, and give each package `imports` and `exports`.
2. Replace relative imports, then ban them. First find the files copied into other repositories: this repository's
   aliases do not resolve there. Load one from an empty copy to check. Paths built from `import.meta.dir` and `..`
   are not imports; the ban does not see them.
3. Save `bun lint --print-config <file>` under the old config. Write `[lint]`, delete the old linter's config, tasks and
   packages, print again, and restore every rule that was lost. Confirm with `bun lint --doctor`. Only now count.
4. Fix by cause. Run the tests after a Bun upgrade even when lint passes: a fixture can change its meaning.
5. Turn on knip, then the commit gate over the whole tree the commit would make: a changed type breaks unchanged files.
6. Measure again (section 1). Report what is on, what is off and why, and what remains.

## 4. The preset and adding a rule

`standard-presets/typescript` still installs the oxlint form
(`mise run preset -- apply|diff|sync typescript --to <repo>`). Do not apply its lint files to a repository that
already keeps its rules in `bunfig.toml`; its `tsconfig.json`, `zod.ts` and `knip.jsonc` are valid for both.

Before writing a gate, show that no type and no lint entry refuses the case; a gate brings its task, exceptions and
tests with it. A check on the shape of code is a lint entry, not a script. Read [adding a lint rule](references/adding-a-lint-rule.md)
before writing one.
