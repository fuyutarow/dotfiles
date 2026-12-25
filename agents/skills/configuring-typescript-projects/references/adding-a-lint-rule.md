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
- **One name for each prohibition.** An override that names a rule key replaces the root's options for that key; it does not merge. So
  a list in `no-restricted-syntax` has to be copied to relax one entry, and the copy misses what is added later, without a word. Write
  each prohibition as a rule of a small plugin (`ban(message, ...selectors)` in `house-plugin.js`); whoever relaxes it writes
  `"house/no-try": "off"` for those files and nothing else changes.
- **Prove each rule.** `bad` snippets that must hit it exactly once and `good` near-misses that must not: in dotfiles
  `standard-presets/tests/house-syntax-cases.json` for the shared rules, `tools/repo/tests/dotfiles-rules.json` for its own. The tests
  fail when a rule has no case.
