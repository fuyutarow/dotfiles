---
name: configuring-typescript-projects
description: >-
  Use to set up, migrate, audit or level the checks of a TypeScript project: lint rules, type check, workspaces, import
  boundaries, knip. Not for code style (writing-typescript), task names, commit or push (wiring-mise-tasks), one script
  (writing-bun-scripts). Invariant: every difference between a repository's checks and the shared level is written in that
  repository with a reason. Exit 0 does not show it. (1) The level is one shared rules file that repositories extend, not a
  document and not a full list copied into each; a check refuses an edited copy. (2) Before calling a setup or migration done,
  compare the rules in force with the shared level (`lint-level`) and account for each missing one. Before reporting that tests
  pass, find the test files the gate does not run, and run them. Remove the old linter's config before counting findings.
  (3) A rule belongs in the level when its failure can be named in one sentence, even with no finding so far. The number of
  findings is never a reason for `off`; what is left is reported as remaining work. Go through every rule the linter offers, not
  only those the repositories use. (4) Order: real workspace packages with `#src/*` and `exports`, then the ban on relative
  imports. Files copied into other repositories cannot use this repository's aliases. (5) Break a cycle by moving the shared part
  out, not by `z.lazy`, dynamic import or a disable comment. (6) Write a gate of your own only for what types and lint cannot
  refuse.
---

# Configuring TypeScript projects

> **Version**: v2612.5.1 (2026-12-25)

**Every difference between a repository's checks and the shared level is written in that repository, with a reason.**
The linter, its file format and the kind of project may change; this does not. It applies `base-usecase-grounding`
(UGP-3, UGP-4) to a project's checks. Settings hold the level, so this page does not list the rules.

## Where things live

| What | Where | Changes when |
|---|---|---|
| The shared level | `standard-presets/typescript/house.oxlintrc.json` and `tsconfig.json` in dotfiles | a failure worth refusing everywhere can be named |
| A repository's copy | installed with `mise run preset -- apply typescript --to <repo>`; its own lint refuses an edited copy, and `preset -- diff` in dotfiles finds a stale one | the shared level changes |
| Its differences, own rules and ignored files | its `.oxlintrc.json`, which `extends` the copy | its own situation changes |

A repository that does not extend the shared file is not level, whatever its own list says. `mise run preset -- diff typescript
--to <repo>` compares a copy with the shared file and exits 1 when they differ; run it from dotfiles. The repository's own
`lint:level` works without dotfiles: it compares the copy with `.oxlint/SHA256SUMS`, which `apply` writes. Keep the copies out
of the repository's formatter and linter, or `bun fmt` rewrites them and the comparison fails.

Facts of Bun 1.5.0 (tried on 2026-12-23), to check again after an upgrade:

- `[lint]` in `bunfig.toml` cannot `extends`; rules written there are a separate list for each repository.
- Through `extends`, `.oxlintrc.json` inherits categories, own rules, `bun/*` rules and `overrides`. `ignorePatterns` in the
  shared file did not take effect: write them in each repository. The oxlint form covers only the `plugins` it names, so name
  `import` and `promise`.

## Measure

```sh
# needs Bun >= 1.5.0; two files of the same kind
mise exec bun@1.5.0 -- lint-level <reference repo>/src/a.ts <this repo>/src/b.ts
```

Repeat it for a test file and for each group of `overrides`. It names missing rules, own rules, single `no-restricted-*` entries and
options that differ, and exits 1 for any. Two own rules of one name are not checked to judge alike. To find what the shared level
itself lacks, run it from dotfiles with `--unaccounted standard-presets/typescript/house.oxlintrc.json` against a repository that has
more: it takes all overrides of that repository and lists what the shared file neither has nor declines. Take each, or write why not,
there or in `declined.toml` beside it. Then break the gates this change touched and see them refuse.

## Decide

- **A ready-made rule** is in the level when the failure it prevents fits in one sentence. A repository that has findings
  writes the difference, with the number left, and works it down; `oxlint-suppressions.json` holds that number and fails
  when it rises, and also when it falls and the file is out of date: `bun lint --fix --prune-suppressions` lowers it. A rule that only counts lines or items names no failure.
- **Completeness** is judged against the linter's own list (`bun lint --rules`), not against the other repositories. Look at
  each rule once; turn on those that prevent a failure, and write at a category's `off` the version and date of that look. Do
  not copy the list into the config. After an upgrade, look only at the difference between the two lists.
- **A rule or gate of your own** costs maintenance: first show that no type and no ready-made rule refuses the case.
  Read [adding a lint rule](references/adding-a-lint-rule.md) before writing one.
- **A relaxation** is found, not guessed: install the shared copy alone, run lint, and write only the pairs of file and rule that it
  reports, by name (`"house/no-try": "off"`). research-record-v3 had relaxed three files by four rules each and needed one or two.
- **House policy** such as the bans on `try` and `throw` is not a TypeScript norm. Do not carry it into someone else's
  repository unasked.
- **One type checker.** Two disagree. Which one is the repository's choice; another than the shared one is a difference with a
  reason, such as project references.

## Order

1. Make `workspaces` match real directories; give each package `imports` (`#src/*`) and `exports`.
2. Find the files copied into other repositories and keep them free of this repository's aliases. Replace the other
   relative imports, then ban them. Paths built with `..` pass a ban on imports, and a
   path without `..` can still name a file that has moved: write them from one root constant, and check that each named
   file exists.
3. Save `bun lint --print-config <file>`. Extend the shared level, delete the old config and packages, print again, and
   restore every rule that was lost. Only now count. A rule that shows no findings may not
   be running: put one violation in and see it refused. A rule that has reached zero shows only that the form it sees is gone:
   count the same failure in other forms (`catch: (e) => e` beside `throw`) before you report a migration complete.
4. Fix by cause. Run the tests after a Bun upgrade even when lint passes: a fixture can change its meaning.
5. Check the whole tree that a push would publish: a changed type breaks unchanged files. Compare the test files in the repository with those the gate runs; a file no gate runs can fail for weeks.
6. Measure again. Report what differs, why, and what remains.
