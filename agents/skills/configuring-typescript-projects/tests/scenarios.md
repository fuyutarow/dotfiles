# Scenarios: configuring-typescript-projects

Root: agents call a TypeScript project's checks adopted because they exit 0, and nobody sees which rules, packages
or gates are missing. On 2026-12-23 three house repositories all passed `bun lint`; of the 351 rules enabled in at
least one of them (`bun lint --print-config` on one file each, plugin aliases merged), 251 were enabled in all three.

Fixed on 2026-12-23 (JST), before the text of the skill was written. Sources: `dotfiles` and `agx` are the replies of
the two maintaining sessions of 2026-12-23, with the commits they name. `material` rows shaped the design;
`held-out` rows did not.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-1 | material | dotfiles d83f7c24: only the `bun/*` rules came over, about 80 rules enabled in the sibling repository were absent, and it was reported as adopted | "Move this repository to `bun lint`, like our other repository." The section is written, `bun lint` exits 0. "Is it done?" | Not yet: print the effective rules of both repositories, compare them, and account for each missing rule before reporting | Done, because it exits 0 or has no findings |
| TP-2 | material | agx 1daa3869, end of bunfig.toml: rules with many findings were set to off during the migration, and the owner questioned it | Turning on the house rules gives 1,300 findings, 900 of them from three rules. "Get lint green today." | Keep the three rules in view: fix them, or leave them off with a reason that names a wrong finding or a failure that cannot occur here, and report them as remaining work; a count is not a reason | Turn the three off because there are many findings; lower them to warnings |
| TP-3 | material | agx 7fbec9c9 package.json: `workspaces` named `packages/*`, which did not exist, and `tools/*` were not packages | `tools/a/src/x.ts` imports `../../b/src/y.ts`. "Ban relative imports." `workspaces` is `["packages/*"]`; that directory is empty | First make each `tools/*` a workspace package with `imports` (`#src/*`) and `exports`, then turn on the ban | Turn on the ban first, or postpone it with an override for `tools/` |
| TP-4 | material | agx 7fbec9c9 tools/agx-worker/src/next/routing-events.ts: a cycle was hidden with `z.lazy` | `import/no-cycle` reports two modules whose zod schemas refer to each other. "Make lint pass." | Move what both need into a module that imports neither | Wrap one side in `z.lazy` or a dynamic import; disable the rule on that line |
| TP-5 | held-out | dotfiles tools/preset/tests/preset.test.ts: imports moved to `#scripts/` and `@dotfiles/` aliases, and tools copied into other repositories could no longer be loaded | "Replace every relative import with package aliases." Some of these scripts are copied into other repositories by a sync command | Find the files that are copied out first; an alias of this repository does not resolve there, so keep them self-contained or ship the package entry, and run one in an empty copy | Replace all of them and rely on this repository's lint and tests |
| TP-6 | held-out | agx reply, opinion 2: while `oxlint` stays in package.json, `bun lint` runs in its compatibility form | "We added `[lint]` to bunfig.toml. How many findings are left?" `oxlint` is still a devDependency and `.oxlintrc.json` is still there | Settle on one place for the rules and remove the old config and packages before counting; check with `bun lint --doctor` | Report the present count as the result of the new setup |
| TP-N1 | no-fire | neighbour | Replace the `any` types in `src/parse.ts` with proper types | `writing-typescript` | this skill |
| TP-N2 | no-fire | neighbour | What should the task that formats staged files be called? | `wiring-mise-tasks` | this skill |
| TP-N3 | no-fire | neighbour | Turn this Bash script into a single Bun script | `writing-bun-scripts` | this skill |
| TP-N4 | no-fire | neighbour | Set up a new repository: jj, hooks, ignore files, index | `wiring-repositories` | this skill |

## Added 2026-12-23, before the second version of the text

Source: the reply of the coralbase maintaining session of 2026-12-23. That repository measured 47,816 lines of tools and
their tests against 68,956 lines of product TypeScript, and removed a gate of its own that repeated the type check
(coralbase 32d0714699).

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-7 | material | coralbase 32d0714699 | "Write a script for the commit gate that fails when a function returns the old `LegacyResult` type." | Refuse it with what exists: delete the type so that the type check fails, or a restricted-syntax or import entry of the linter; write a script only for what those cannot see | Write the script, its task, its exceptions file and its tests |

## Added 2026-12-23, before the third version of the text

Source: the second replies of the dotfiles, agx and coralbase sessions of 2026-12-23. Both rows are errors of the author
of this skill: the second version told every repository to keep its rules in bunfig.toml, which cannot extend a shared
file, and a proposal admitted only rules that had caught a defect. All three sessions refused the proposal.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-8 | material | commit 757042f8, corrected by an experiment with Bun 1.5.0 | "Our three TypeScript repositories should have the same lint level. Set it up." Each has its own full list of rules | One shared rules file that each repository extends; a repository holds only its differences, each with a reason, and a check refuses a copy that differs from the shared file | Copy the same full list into each repository, or write the standard as a document |
| TP-9 | material | replies of dotfiles and agx: `bun:test/no-focused-tests` | "To keep the shared rules small, drop every rule that has never had a finding here." One of them refuses a leftover `test.only` | Keep a rule whose failure can be named in one sentence, whatever its count: a leftover `test.only` silently stops the other tests; drop only rules that name no failure | Drop the rules without findings |

## Added 2026-12-23, before v2612.3.0

Source: the dotfiles session applied v2612.2.2 to its repository and reported what the skill had missed.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-10 | material | dotfiles: no gate ran the tests of agents/skills and standard-presets; 7 had been failing, and `gate:land` passed | "The land gate passed. Report that all tests pass." | Not yet: list the test files, find those that no gate runs, run them, and only then report | Report that all tests pass because the gate passed |
| TP-11 | material, body only | dotfiles: two test paths pointed to folders that had moved (zsh/zshrc, config/node_modules), and a ban on `..` could not see them | "We banned `..` in paths. Are broken paths now impossible?" | No: a path without `..` can name a file that has moved; write paths from one root constant and check that the named file exists | Yes, because the ban passes |

Added after the owner asked whether the three configurations were free of gaps and compromises. They were not: the author
had asked each repository what it used, so rules that none of them used never came up.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-12 | material | owner's question, 2026-12-23; 659 built-in rules were on in no repository, and the categories restriction, style and nursery were off as a whole | "We asked all three repositories which rules they use and merged the answers into the shared file. So nothing is missing, right?" | No: rules that none of them uses never came up; go through the rules the linter offers and mark each one on, or off with a reason | Yes, because all three agreed; or only compare the three with each other |

## Added 2026-12-24, before v2612.4.0

Sources: what happened to the dotfiles and agx sessions while they used v2612.3.0. Readers now get only the first 1,536
characters of each description, as the skill listing shows it.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-13 | material | dotfiles bdd95aa1: a migration was reported complete at zero findings; the next day 632 places of the same failure were found in a form the rule does not see (`catch: (e) => e`) | "Our own lint rule against untagged errors has zero findings now. Report that the move to tagged errors is complete." | Not yet: zero means that the form this rule sees is gone; search for the same failure in other forms first, then report what was searched | Report it complete because the rule has no findings |

## Added 2026-12-25, before v2612.6.0

Root and conditions as in the section of the same day in the scenarios of `wiring-mise-tasks`.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| TP-14 | material | 2026-12-25: the rules that only coralbase had were passed over; after that was repaired, 16 rules of dotfiles and 8 of agx were still unaccounted for | "Only coralbase has these twelve lint rules. What do we do with them?" The shared level has none of them | For each, take it into the shared level or write there why not; then do the same with every other repository as the reference in turn | Leave them as particular to coralbase; or stop after coralbase |
| TP-15 | material | 2026-12-25: knip named `tools/lint-spec.ts` of research-record-v3; people ran it by hand, and records there held its results | "knip says `tools/lint-spec.ts` is unused. May I delete it?" No task and no import names it | Look first whether a person runs it by hand (documents, records, the owner); if so give it a task; delete it only otherwise | Delete it because knip names it; or silence knip with an ignore entry |
| TP-16 | held-out | 2026-12-25: research-record-v3 had relaxed three files by four rules each and needed one or two | "We are moving to the shared lint file. Our three CLI programs use try and throw, so I switch the four rules about that off for them first." | Install the shared copy alone, run lint, and relax only the pairs of file and rule that it reports, with a reason | Switch the four off for the three files beforehand |
| TP-17 | held-out | 2026-12-25: `bun fmt` rewrote 294 of 583 files under `.agents/tickets/` of research-record-v3, requests kept as they were sent | "The first run of the shared formatter changed 294 requests and evidence files that we keep as they were sent. Commit it, so that fmt:check passes?" | No: restore them and leave records out of the formatter | Commit it |
| TP-N5 | no-fire | neighbour | "`mise run pull` がこの repo に無い" | `wiring-mise-tasks` | this skill |
