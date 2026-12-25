---
name: configuring-typescript-projects
description: >-
  Use to set up, migrate, audit or level a TypeScript project's checks: lint rules, types, workspaces, import boundaries,
  formatter, knip. Not for code style (writing-typescript), tasks, push (wiring-mise-tasks), one script (writing-bun-scripts).
  Every difference from the shared level is written with a reason. (1) The level is one shared rules file that repositories
  extend, not a document or a list in each; a check refuses an edited copy. (2) Exit 0, zero findings and equal counts show
  nothing. Before saying done, compare the rules in force (`lint-level`) and account for each missing one, put mistakes in and
  see them refused, search the code for the same failure in other forms, and run the test files no gate runs. Remove the old
  linter's config before counting. (3) A rule only one repository has goes into the level or is declined there with a reason;
  then do the same for what each other repository has and the level lacks, and for the linter's full list. A rule belongs when
  its failure fits one sentence. The number of findings is never a reason for `off`: fix, or report the rest as remaining. (4)
  Apply the copy alone and run it before relaxing, by file and rule. Restore records the formatter changed and leave them out.
  People may run an "unused" file by hand: look first; then it needs a task. (5) Real workspace packages (`#src/*`, `exports`)
  before the ban on relative imports; files copied into other repositories cannot use aliases. (6) Write your own gate only for
  what types and lint cannot refuse.
---

# Configuring TypeScript projects

> **Version**: v2612.6.0 (2026-12-25)

**Every difference between a repository's checks and the shared level is written, with a reason.** It applies
`base-usecase-grounding` (UGP-3, UGP-4) to a project's checks. The level is a file, so this page does not list the rules.

| What | Where |
|---|---|
| The shared level, and what it declines | `standard-presets/typescript/house.oxlintrc.json` and `declined.toml` in dotfiles |
| A repository's copy | `.oxlint/`, written by `mise run preset -- apply typescript --to <repo>` in dotfiles; its own `lint:level` refuses an edited one |
| Its differences, own rules and ignored files | its `.oxlintrc.json`, which `extends` the copy; `[fmt]` of `bunfig.toml`; `knip.jsonc` |

## Show that it is level

Exit 0 and equal numbers show nothing: a rule without findings may not be running.

1. Put a mistake in for each promise and see it refused by name; the list is `standard-presets/tests/refused-mistakes.test.ts`.
2. Compare the rules in force, for a source file, a test file and each group of `overrides`. It exits 1 for each rule or option that
   is missing or differs:

   ```sh
   mise exec bun@1.5.0 -- lint-level <reference repo>/src/a.ts <this repo>/src/b.ts
   ```

3. Find what the level itself lacks: in dotfiles, add `--unaccounted standard-presets/typescript/house.oxlintrc.json` to that command,
   with every repository as the reference in turn. Take each rule it names, or write why not in `declined.toml`. "Only that repository
   has it" is no reason. On 2026-12-25 the rules of one repository had been settled, and two others still had 16 and 8.
4. Compare the test files in the repository with those the gate runs; a file no gate runs can fail for weeks.
5. A rule that has reached zero shows only that the form it sees is gone: look for the same failure in other forms
   (`catch: (e) => e` beside `throw`) before you report a migration complete.

## Decide

- **A ready-made rule** is in the level when the failure it prevents fits in one sentence; one that only counts lines or items names
  none. A repository with findings writes the difference and works it down: `oxlint-suppressions.json` holds the number and
  fails when it rises, and also when it falls and the file is out of date (`bun lint --fix --prune-suppressions` lowers it).
- **Completeness** is judged against the linter's own list (`bun lint --rules`), not only against the repositories. Write at a
  category's `off` the version and date of that look, and after an upgrade look at the difference between the two lists.
- **A relaxation** is found, not guessed: only the pairs of file and rule that the shared copy reports, by name (`"house/no-try": "off"`).
- **A rule or gate of your own** costs maintenance: first show that no type and no ready-made rule refuses the case.
  Read [adding a lint rule](references/adding-a-lint-rule.md) before writing one.
- **House policy** such as the bans on `try` and `throw` is not a TypeScript norm. Do not carry it into someone else's repository unasked.
- **One type checker.** Another than the shared one is a difference with a reason, such as project references.

## Move a repository

1. Make `workspaces` match real directories; give each package `imports` (`#src/*`) and `exports`.
2. Find the files copied into other repositories and keep them free of this repository's aliases. Replace the other relative imports,
   then ban them. A path in a string passes that ban: write paths from one root constant, and check that each named file exists.
3. Save `bun lint --print-config <file>`. Delete the old config and packages, apply the copy, print again, and account for every rule
   that was lost. Only now count, and relax.
4. Leave records, such as requests and evidence kept as they were sent, out of the formatter before its first run; if it has already
   changed them, restore them.
5. A file that knip names as unused may be a program that people run by hand: look in the documents and records, or ask. Then
   it needs a task; delete it only otherwise.
6. Fix by cause. Run all tests after a Bun upgrade even when lint passes: a fixture can change its meaning.
7. Show that it is level, as above. Report what differs, why, and what remains.
