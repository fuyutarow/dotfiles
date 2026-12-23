# Adding a lint rule

A rule about the shape of code — a syntax form, an import, a call — is an oxlint entry,
not a script. Write a custom script only for what oxlint cannot see (several files at once,
repository state, non-TypeScript files), and record that reason in the script's header.
When a script's check becomes expressible in oxlint, move it and delete the script, its task,
its exception file and its tests in the same change.

- **Selectors cover every form of the construct.** An import appears as `ImportDeclaration`,
  `ExportNamedDeclaration`, `ExportAllDeclaration`, `ImportExpression` (all with `source.value`)
  and `TSImportType` (`import("x").T`, also `source.value`); a rule that names only the first
  lets the others through.
- **One plugin alias per group you may switch off.** An override that names a rule key replaces
  the root's options for that key; it does not merge. Give each separately exempted group its
  own alias — a one-line `export { default } from "oxlint-plugin-eslint"` registered in
  `jsPlugins` of `.oxlintrc.json`, or `plugins` of `bunfig.toml` `[lint]` — so turning one group
  off for some files keeps every other group in force there.
- **Prove each entry.** In dotfiles, add a `fixtures.json` row per entry: `scope` (the alias), `entry`
  (its index), `bad` snippets that must hit it exactly once, and `good` near-misses that must not.
  `standard-presets/tests/oxlint-custom.test.ts` also fails when an entry has no row.
