---
name: wiring-mise-tasks
description: >-
  One set of mise verbs with one set of guarantees for every repo; equal names alone level nothing.
  (1) `commit` records named files locally and moves nothing others share. (2) `push` is the only way to the shared branch: no
  `land`, no `commit --push`. It puts the change on the newest remote head, runs checks that take seconds (types, lint, format)
  on that very tree, names the tests it did not run, refuses another person's unpushed commits, and tries again a few times
  when someone came first. Do not make a push wait for the full tests. (3) A release or deploy publishes only content that passed
  the full `check`; when the branch moved, it stops. (4) A test too slow for `check` gets a named moment before users get the
  code, `check` prints it as not run, and the check fails on a test file with no moment: give it one, do not delete it.
  (5) After a failure caused by load, run only the failed files again on the same content and keep their names in the record.
  (6) `up` moves direct dependencies too: with exact versions `bun update` does not, so fix the task. (7) lint, test and check
  change no tracked file. Verbs (setup/i, fmt/f, fmt:check, fmt:staged, lint/l, test/t, up/u, check/c = all-gates
  aggregate; jj repos add commit/pull; tokens resolve via `mise run` / the `m` alias) with templates for
  Julia, Rust, Python and TypeScript and a gate (scripts/mise-contract.ts) that the names resolve. MANDATORY — read
  before naming, adding or removing any mise task, scaffolding a task runner, auditing drift, or when `mise run X` dies
  with "no task found" — mise タスク設計, 命名, 追加, 新リポの雛形, ドリフト監査. Cuts: which tool a language uses →
  writing-<lang>; lint level → configuring-typescript-projects; which tests to write → writing-tests; TeX tasks →
  compiling-latex. English skill; respond in the user's language (default Japanese).
---

# Wiring mise tasks — one verb contract, per-language bodies

> **Version**: v2612.3.0 (2026-12-23) — commit is local, push is the only way out and takes seconds, a release needs the full check.
> Owns the task graph, naming, template fragments and resolution gate.
> Dated tool facts, provenance and rulings live in `references/recipes.md`.

Language owners choose tools and coverage; the matrix below summarizes their current task wiring.
Keep matrix and recipes consistent in substance; do not compare wording for byte identity.
Ship referenced files together. Verify from this skill directory:

```sh
test -f references/recipes.md || echo MISSING recipes; for t in julia rust python typescript polyglot; do test -f templates/$t.mise.toml || echo MISSING $t; done; test -f scripts/mise-contract.ts || echo MISSING gate; test -f tests/forge-verification-ledger.md || echo MISSING ledger
```

## Language & stable tokens

English skill; respond in the user's language (default Japanese). Stable tokens, fixed even
inside Japanese prose: **verb contract**, **token**, **HARD / SOFT**, **resolution**, **gate**,
**waiver**, **view / SSOT**, **筋肉記憶**. Two deliberate Japanese seams — do not "fix" either:
template task descriptions/comments (they ship into repos whose `mise tasks` output is read in
Japanese), and corpus artifacts quoted as evidence (mise.toml header comments stay verbatim).

## What the verbs guarantee

A person types `up`, `fix`, `check`, `commit` and `push`; `fmt`, `lint` and `test` are parts that also run alone. The names are
worth having only because the same things hold in every repository. Two groups receive a change, and they need different checks:

| Receiver            | Task            | What it guarantees                                                                                       | Time    |
| ------------------- | --------------- | -------------------------------------------------------------------------------------------------------- | ------- |
| nobody yet          | `commit`        | Exactly the named files, recorded locally; no shared bookmark moves. `.` is for a workspace of one's own | instant |
| people who build it | `push`          | Types, lint and format hold on the very tree that leaves, so nobody else's work stops                    | seconds |
| people who use it   | release, deploy | The full `check` passed on that content                                                                  | minutes |

1. **`push` is the only way to the shared branch.** It puts the change on the newest remote head, checks that tree, pushes it, and
   tries again a bounded number of times when someone came first. It refuses to publish another person's unpushed commits and
   names them. There is no `land` and no `commit --push`: a worker's change leaves from its workspace by the same push. A
   repository may add the tests of the changed paths when they are short.
2. **A release or deploy publishes only content that passed the full `check`**, and stops when the branch has moved. A record of
   a pass belongs to the content of the tree. A push does not wait for one: every rebase would make it void.
3. **Every test has a moment that must run it** before users get the code. The check fails on a test file that no moment runs; the
   repair is to give it one, not to delete it.
4. **A result names what it does not cover**: tests not run, failures already known, and tests that passed only when run again.
   After a failure caused by load, run only the failed files again on the same content.
5. **`lint`, `test` and `check` change no tracked file.** A task that does, such as `fmt`, `fix`, a code generator or a deploy
   that writes a record, says so in its description. `up` is the verb that moves the versions of dependencies, direct
   ones included, and of pinned tools. `fmt` and `fmt:check` cover the same files.

The price of a short push is that a fault only tests can find may reach the shared branch; it is found before a release at the
latest. Prove the guarantees by breaking them: a type error must stop a push, a failing test must stop a release, and a push
must refuse while another person's unpushed commit lies below it.

## THE LAW

> The verb contract is repo-invariant; only the bodies vary by language. Every muscle-memory
> token resolves via `mise run <token>` in every repo — an unresolved token is drift, and drift
> is caught by the gate (`scripts/mise-contract.ts`), never by memory. Grammar and contract are
> argued ONLY in this file; templates and repo mise.tomls are VIEWS — change the rule here and in
> the gate, then propagate, never the reverse.

Forging incident (2026-07-17): `m up` (= `mise run up`) died in xoria — the one workspace repo
with no `up` task. The convention existed only as hand-copied header comments across five
mise.tomls (「命名規則(consumer repository/correoと同一)」…), with no SSOT and no gate — exactly the drift this
skill now closes.

## The verb contract

| Token(s)      | Tier        | Meaning                                                                                                                                                                                                                                                       |
| ------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fmt` / `f`   | HARD / HARD | format in place; >1 language → depends-only aggregate over `fmt:<lang>`                                                                                                                                                                                       |
| `fmt:check`   | HARD        | non-mutating format verification (the CI form of fmt)                                                                                                                                                                                                         |
| `fmt:staged`  | SOFT        | in jj mode, verify selected snapshot files in a temporary candidate copy and refuse files needing formatting; in Git migration mode, format staged files and re-stage exactly them, refusing partial hunks. The consumer owns a copied `tools/fmt-staged.ts`. |
| `lint` / `l`  | HARD / SOFT | static analysis, report-only (fixes belong to `fix`)                                                                                                                                                                                                          |
| `fix`         | SOFT        | apply the linter's safe fixes, then format; a finding without a safe fix is printed and fails                                                                                                                                                                 |
| `test` / `t`  | HARD / SOFT | the test surface; blocked-with-pointer is legal (body may `exit 2` naming focused `test:*` — the TOKEN must still resolve)                                                                                                                                    |
| `up` / `u`    | HARD / SOFT | dependency update — the lockfile-moving verb                                                                                                                                                                                                                  |
| `check` / `c` | HARD / SOFT | ALL-GATES AGGREGATE: depends-only, never a body; CI = `mise run check`                                                                                                                                                                                        |
| `setup` / `i` | SOFT / SOFT | instantiate deps/toolchain (Rust legitimately waives: cargo resolves at build)                                                                                                                                                                                |

**jj repos** (a `.jj/`, with or without a colocated `.git/`) add three HARD verbs.
jj runs no git hooks, so these provide the commit gate, post-merge step, and guarded bookmark push:

| Token    | Tier              | Meaning                                                                                                                                                                                                                                                                                                                                      |
| -------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commit` | HARD in a jj repo | record exactly the named files, both names of a rename, on this workspace's line of work; move no bookmark, check nothing. `.` only in a workspace with one writer.                                                                                                                                                                          |
| `pull`   | HARD in a jj repo | `jj git fetch`, then `jj rebase -b @ -d 'trunk()'`; a repo with `hook:post-merge` runs it last                                                                                                                                                                                                                                               |
| `push`   | HARD in a jj repo | rebase this workspace's commits on the newest `alpha@origin`, apply pending releases, run `push:check` in a checkout that holds only the tree that leaves, then move alpha and push in one step; up to three times when someone came first. Refuse a conflict (taking the rebase back) and another session's unpushed commits (naming them). |

Both, with `check` and the record a deploy asks for, are one file that needs only Bun, jj and mise:
`mise run preset -- apply publishing --to <repo>` from dotfiles. The tasks to add are in `standard-presets/README.md` there.
What differs between repositories goes into its own tasks (`push:check`, `check:parts`, `push:release`), never into the copy.

A worker's result leaves from its own workspace: read it, `agx worker judge <run> accept`, then in that workspace
`mise run commit -- -m '<message>' -- .` and `mise run push`, and `agx ws rm <slug>`. Deployment is separate.
Defaults live in `scripts/config-registry.ts` (`LAND_HOSTS`); deployment runs pull then deps per host only after push succeeds, and dry-run previews in disposable copies without changing the original checkouts.

- **Resolution** = the token is a LOCAL task name or alias (`mise tasks ls --json`, source under
  the repo root — global `~/.config/mise` tasks do not count). Contract helpers are source owned
  by that repository under `tools/` and run through a runtime pinned there.
- **`mise tasks` lists entry points.** A task that exists only as a dependency of another (a
  `fmt:*`, `lint:*` or `test:*` part of an aggregate) carries `hide = true`: it still runs by name and
  as a dependency, but `mise tasks` omits it. Anything a README or skill tells a person to type stays
  visible. A reader of the graph passes `--hidden` (`mise tasks ls --json --hidden`), or hidden tokens
  look unresolved. `bun test --parallel` without paths finds every test file
  itself, so no test can be left out of `test` by a missing name; `pathIgnorePatterns` in bunfig.toml names what is not run.
- **Always invoke via `mise run`** (user alias `m`). NEVER bare `mise <token>`: `fmt`, `i`, `t`,
  `r` shadow mise BUILT-INS — observed: bare `mise fmt` runs mise's own mise.toml formatter, not
  the repo task.
- **Waiver** = a visible hole: `# mise-contract: waive <token> -- <reason>` in mise.toml. Waiving
  a verb waives its standard alias (one decision per family). Silent absence is the failure mode;
  a waiver is a recorded decision.

## J1 pre-commit interface — the earlier form

Repositories that still run `scripts/jj-commit.ts` of this skill check at the commit, through this interface. A repository that
adopts the guarantees above drops it: a commit reaches nobody, and `push:check` reads the whole tree that leaves.

Invoke `mise run commit -- -m '<message>' [--push] -- <repo-relative-path>...`.
The wrapper snapshots the working copy before running the task `hook:pre-commit`.
The hook receives:

| Variable               | Value                                                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRECOMMIT_VCS`        | `jj`                                                                                                                                                                                    |
| `PRECOMMIT_PATHS_FILE` | Temporary file outside the checkout: UTF-8 paths separated and terminated by NUL. Explicit arguments after `--` are preserved exactly, including order, duplicates and directory paths. |
| `PRECOMMIT_REV`        | Full commit ID of the snapshotted `@`; immutable even if the worktree changes.                                                                                                          |
| `PRECOMMIT_BASE`       | Full commit ID of `@-`; a single parent is required.                                                                                                                                    |

Consumers enumerate `jj diff --from "$PRECOMMIT_BASE" --to "$PRECOMMIT_REV" --name-only`,
filter the result to the paths file, then read each file with
`jj file show -r "$PRECOMMIT_REV" -- <path>`. Treat file arguments as literal jj filesets
(`root-file:` plus a quoted string) when paths contain fileset metacharacters.
Directory selections match their descendants; explicit filenames are literal, never globs.
Deletions have no content at REV. Include both selected sides of a rename.
For arbitrary filenames, the companion diff template `path ++ "\\0"` avoids newline ambiguity.
Use `--ignore-working-copy` for consumer reads: the fixed revision is the authority.

The consumer owns a copied `tools/jj-precommit.ts`, which implements context validation,
enumeration and snapshot reads.
Collection gates use BASE with selected REV paths overlaid (`jjCandidate`), so unrelated dirty
skills and new files cannot enter the candidate. Read unchanged dependencies from BASE.
In jj mode `fmt:staged` verifies a temporary candidate copy; if formatting would change selected
bytes, it refuses and asks the caller to format and retry. Consumers must not rewrite the
checked files. The wrapper also refuses selected-content or parent drift after a passing hook.

A nonzero hook exit aborts without a commit, bookmark move or push. The paths file lives only
through the hook and is removed on success or failure. `--records` appends resolved finished
`research_record/` paths to any explicit selection; unfinished run directories stay excluded.
After a passing gate, `jj commit` records the literal selection; other dirty paths remain in `@`.
`--push` fetches and pushes with a three-attempt bound. If alpha moves between fetch and push, it
reports the competing commit, rebases the new commit onto `alpha@origin`, and retries; it never
force-pushes or discards the local commit. A conflicted rebase stops with the conflicted paths and
the `jj resolve` recovery command. After a clean rebase, the pre-commit gate reruns only when a
selected path changed; otherwise the script reports that the original selected snapshot remains
valid. Exhausted retries name the push race and competing commit. The installed jj transport may
itself require Git for remote operations.

When `PRECOMMIT_VCS` is unset, a migrating consumer keeps its old Git-index/ tracked-file path.
Mark each fallback `TODO(J1)` and remove it after research project and records store adopt this interface.
Missing or malformed jj variables must fail closed; never silently use the Git fallback.

## The grammar

1. Separator is `:` ONLY — `<domain>:<action>`. A hyphen never replaces the separator
   (`link-dots` → `link:dots`); hyphens inside a segment are flagged by the gate — prefer one word.
2. do/verify pairs are `X` + `X:check` (`fmt`/`fmt:check`, `up`/`up:check`, `solver:render`/`solver:check`).
3. `check` is the aggregate CI gate. Every gate task you adopt lands in `check.depends` **in the
   same edit** that creates it — a gate outside `check` is decoration.
4. A single clean word carries one of three things: a contract verb, a cross-cutting hygiene
   gate (`banned`, `records`, `claims`, `taxonomy`), or a read-only report that stands alone on
   its object (`loc` — prints, mutates nothing, gates nothing). A mutating task or a gate outside
   `check` is never a bare word. Two or more siblings on one object → namespace them
   (`lint:*`, `slides:*`, `papers:*`); the second sibling renames the bare word in the same edit
   (`loc` → `stats:loc`). A bare word must not shadow a mise built-in (`ls`, `run`, `use`…).
5. Polyglot: repo-level verbs are depends-only; language bodies live in `<verb>:<lang>` subtasks
   (`references/recipes.md` §6, consumer repository exemplar).
6. Git hooks: `hook:<event>` is the task a `.githooks/<event>` shim runs. Its name repeats git's
   hook name verbatim — the one place a hyphen is allowed; `mise-contract` exempts exactly those.
   Its shape is `wiring-repositories` HOOK-1. It composes verbs already in `check`, so rule 3
   holds. The mise facts a hook depends on (`:::`, `raw = true`) are
   `references/recipes.md` §8. Templates ship `hook:pre-commit = ["fmt:staged", "lint"]`.
   Julia ships `["fmt:staged"]` alone. Its starter `lint` reuses the whole-tree `fmt:check`.
7. Object first, action after: the first segment names what the task acts on (`web`, `docs`,
   `chain`, `localnet`), later segments the action (`web:deploy`, `localnet:up`). One object's
   tasks then share one prefix — `deploy:testnet` beside `testnet:publish` splits them. A task
   whose body differs only by environment takes it as an argument
   (`chain:publish` given `--network testnet`), not as a name segment. The gate WARNs on a
   word that leads one name and ends another. A contract verb is exempt in either place: last it
   is the action (`okf:lint`, `X:check`), first it is a verb namespace whose object comes last on
   purpose (`lint:bun`, `test:android`; rules 4–5).

## Per-language bodies — the matrix

Verified snapshot + provenance + conflict rulings: `references/recipes.md` — read it BEFORE
deviating from a cell; the matrix here is the working summary.

| Verb                | Julia                                              | Rust                                                              | Python (uv)                    | TS (bun)                                                                     |
| ------------------- | -------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------- |
| setup               | `Pkg.instantiate(); Pkg.precompile()`              | _(waived)_                                                        | `uv sync`                      | `bun install --frozen-lockfile`                                              |
| fmt                 | `-m Runic --inplace .`                             | `cargo fmt --all`                                                 | `uv run ruff format`           | `bun fmt`                                                                    |
| fmt:check           | `-m Runic --check .`                               | `cargo fmt --all -- --check`                                      | `uv run ruff format --check`   | `bun fmt --check`                                                            |
| fmt:staged `--tool` | `jl=julia --project=. -m Runic --inplace`          | `rs=rustfmt --edition <Cargo.toml edition>`                       | `py,pyi=uv run ruff format`    | `ts,tsx,js,json=bun fmt --no-error-on-unmatched-pattern`                     |
| lint                | tiered: fmt:check reuse → Aqua+ExplicitImports+JET | `cargo clippy --workspace --all-targets -- -D warnings`           | `uv run ruff check`            | `bun lint` (rules and type check; level → `configuring-typescript-projects`) |
| test                | `Pkg.test()`                                       | `cargo test --workspace`                                          | `uv run pytest`                | `bun test`                                                                   |
| up                  | `Pkg.update()`                                     | cargo-edit: `cargo upgrade --incompatible allow` + `cargo update` | `uv lock --upgrade && uv sync` | `bun update`                                                                 |

TeX: leaf tasks (`latex:*`) are owned by `compiling-latex`; the repo-level `check` aggregates
`latex:check`. That skill's template instantiates THIS grammar for TeX.

Rust cells cover one Cargo workspace with default features.
Before instantiating them, obtain package, feature and test-mode scope from `writing-rust` RG5.
Additional workspaces and supported feature combinations need named leaf tasks, composed here.

## Two rules the task graph cannot be sound without (2026-07-25, measured)

| Rule                                                                                                                                                     | Artifact                                                                                                                                                                                         | Origin                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **RUNTIME-DECLARED** — every recognized runtime a task body invokes (including Go, Python, Ruby and Java) is declared and pinned in `[tools]`.           | `mise-contract.ts` prints `OK tools: <x> declared`; an invoked-but-undeclared runtime FAILs.                                                                                                     | Census 2026-07-25, 3 repos: two had no `[tools]` section at all, the third declared one runtime of four. Every one of them invoked runtimes from task bodies regardless. |
| **BODY-IS-DECLARATION** — a task body is a launcher, not a program. Over 10 non-blank lines, **or any branching/parsing logic**, moves to a script file. | `mise-contract.ts` FAILs on BOTH halves (2026-08-30). Control flow = `if`/`for`/`while`/`until`/`case`/`[` test/`test` at command position. Comments and quoted spans are stripped first. `&&`/` |                                                                                                                                                                          | ` are not tells. | `cc:install-mcp` was a 52-line body that pruned nothing for weeks, invisibly. A body in TOML **cannot be imported or tested**. |

> `実測` 2026-08-30. Two defects, one cause. Only the LENGTH half was ever enforced. And the
> section parser split on the first line-initial `[`. So a `'''` body holding `[ -z "$x" ]` ended
> its own section. The closing `'''` was never found, and **the body vanished from the gate**.
> Proven with a 14-line fixture: no over-length FAIL, and the runtime census counted one
> task instead of two. The gate was blind to exactly the bodies most likely to violate it. With
> the parser fixed and control flow detected, five repos went from **8 violations to 39**.

The first rule exists because the two halves are not separable: a body that says `bun x` is only
correct if `[tools]` says `bun`. Pinning was previously routed out of this skill as model-native
trivia, and the result was a task graph resting on whatever each machine happened to have.

The second is `writing-bun-scripts`' NO-NEW-BASH at the mise boundary. That skill owns the rule
(bash only as a thin shim); this owns where the boundary falls in `mise.toml`. Once a runtime is
declared under the first rule, moving a body to `scripts/*.ts` costs nothing — mise provisions it.

## Templates and the gate

- **Scaffold**: templates are fragments, not ready-to-run repositories. A notebook repo
  (`keeping-research-notebooks` homes §0) uses recipes §1 NOTEBOOK-JULIA for Julia bodies.
  Copy the nearest one, select runtime versions in `[tools]`, and fill the actual roots and coverage.
  Preserve verbs and aliases; verify the materialized configuration before calling it ready.
- **Verify — after EVERY mise.toml edit**: run the consumer's copied
  `tools/mise-contract.ts` through a runtime in its `[tools]` pins (for example,
  `bun tools/mise-contract.ts`).
  Exit 0 = contract holds (WARNs allowed) · 1 = HARD violation · 2 = environment error. The gate
  is resolution-based by design — do NOT rewrite it as mise.toml regex parsing (rejected
  precedent; evidence in the ledger).
- **Split tasks and tool authority**: root tasks, `mise/tasks/**/*.toml`, and TOML files selected by `task_config.includes` receive body/runtime checks. A repository-owned checker audits literal commands in tasks, package scripts, and JS/TS scripts/tests against `[tools]`, commands in that repository's `tools/`, exact Bun lock entries and OS base commands. It also rejects forbidden alias packages in both `package.json` and the lockfile. Keep its source and policy with the repository; detail and limits: [references/tool-authority.md](references/tool-authority.md).
- **Wire per repo**: a consumer that adopts `mise:contract` stores its checker under its own
  `tools/` and invokes it with the pinned runtime. A repository gate must not depend on a
  machine-wide operator tool or a dotfiles/skill path.
- **`fmt:staged` body**: `bun tools/fmt-staged.ts --tool
  '<ext>[,<ext>]=<command>' [--exclude '<glob>']`. Give one `--tool` per formatter: the `fmt`
  command without its path. It runs in the commit gate, so the repository owns
  `tools/fmt-staged.ts` and declares `bun` in `[tools]`.
- **Prove the gate fires** after any gate edit: run it against a repo known to miss a token and
  watch it FAIL (xoria pre-fix was the forge's proof case). A gate never seen red is decoration.

## Execution model — solo; fleets only for multi-repo audits

The modal invocation — writing or editing ONE repo's mise.toml — is SOLO, zero agents (spawn
overhead exceeds the work). A drift audit over ≥3 repos fans out ONE read-only gate-runner per
repo. Evidence is CITATION-RELAY: a compliance verdict must carry the gate's verbatim output
lines + exit code — an agent's bare PASS is zero evidence. No harness → the same passes, serial.
Durable operating guidance from a frontier model (Fable 5, 2026-07), encoding a production
failure observed the day of forging; if a constraint here feels unnecessary, that feeling is the
failure mode — follow the map.

## MUST-NOT-FIRE — and the fire/no-fire set

FIRES:

| Ask                                                                | Why                                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| 「xoria に up タスク足して。`m up` が no task up found になる」    | the forging incident shape                                                  |
| 「新しいリポに mise.toml 置いて。Rust プロジェクト」               | scaffold — copy `templates/rust.mise.toml`                                  |
| 「タスク名 `fmt-md` と `fmt:md` どっち？」                         | grammar rule 1                                                              |
| "add a test task to this repo's task runner"                       | verb contract, no "mise" keyword needed                                     |
| 「全リポで `mise run f` が効くか監査して」                         | multi-repo audit — the fan-out case                                         |
| 「pre-commit で整形チェックに止められる。in place で直してほしい」 | `fmt:staged` + `hook:pre-commit` shape (with `wiring-repositories` HOOK-1c) |
| 「このプロジェクトのタスク体系を consumer repository と揃えたい」  | contract adoption, no headline keyword                                      |
| 「jj のリポで `mise run commit` が無いと言われる」                 | jj verbs — copy the template block                                          |

Co-fire:

| Ask                                                                                         | Order                                                                                         |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 「papers リポに mise タスク組んで」                                                         | `compiling-latex` FIRST (TeX bodies, `latex:*` template); this skill for the repo-level verbs |
| 「Julia の新リポ、lint どこまで入れる？」                                                   | `writing-julia` (JG2/JG3 substance) + this skill (the two-tier wiring, recipes §1)            |
| "Wire tests for a root Cargo package with helper members and a separate examples workspace" | `writing-rust` RG5 defines coverage → this skill wires the declared scopes                    |

MUST NOT fire (route):

| Ask                                                               | Route                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 「latexmk がエラーで落ちる」                                      | `compiling-latex` — TeX build internals                                                                                                                                                                                                      |
| 「clippy の warning 直して」                                      | `writing-rust` — the code, not the graph                                                                                                                                                                                                     |
| 「hook で `mise run check` を強制したい」                         | declared local configuration and executable checks — enforcement machinery (this skill only names the task)                                                                                                                                  |
| 「mise で node 20 に固定したい」 — a pin with NO task invoking it | model-native. But a runtime any task body INVOKES is this skill's business: see RUNTIME-DECLARED below (2026-07-25 reversal — this row previously routed all of `[tools]` away, and the census found 3/3 repos invoking undeclared runtimes) |
| 「この justfile にタスク足して」(他家リポ)                        | no skill — house repos have no justfile; other projects' justfiles are their own convention                                                                                                                                                  |

## Routing — sibling cuts (typed)

| Sibling                                                                    | Cut                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `writing-julia` / `writing-rust` / `writing-python` / `writing-typescript` | PURPOSE — "which tool/flags are CORRECT for language L?" → theirs; "which verb, what name, where in the graph?" → here. Matrix cells cite them; conflicts are recorded as rulings in `references/recipes.md`, never silently overridden.                                                                                                                                              |
| `compiling-latex`                                                          | PURPOSE — TeX toolchain + `latex:*` leaf tasks → there (its `assets/mise-latex.toml`); cross-language verb contract + grammar → here. Reciprocal pointer lives in its Core Decisions. Both sides agree in SUBSTANCE; do not diff for byte-identity.                                                                                                                                   |
| local configuration source and executable checks                           | PURPOSE — hooks/settings/CLAUDE.md enforcement follows declared local sources and checks; the task graph a hook invokes → here. `mise run check` as a verification loop is the seam: the loop's existence is local policy, its shape is this contract.                                                                                                                                |
| `driving-cocoindex`                                                        | no overlap — ccc state facts are theirs entirely.                                                                                                                                                                                                                                                                                                                                     |
| `wiring-repositories`                                                      | CARDINALITY — the names carry the cut: this wires ONE artifact, that wires the SET. This task graph, its verbs, its `templates/*.mise.toml` → here, INCLUDING 「新リポに mise.toml 置いて」. Which layers a repo admits, in what order, and whether the joint holds → there; it calls this skill for the mise layer and ships no competing template. Agree in SUBSTANCE; do not diff. |

## Reference index

| File                                 | Covers                                                                                                                                                                | Read when                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `references/repository-presets.md`   | jj-first setup, repository tool authority, optional SDK portability and gate lanes                                                                                    | adopting the reference checker-derived repo-local patterns                          |
| `references/recipes.md`              | per-cell provenance grades, the lint-tier / test-blocked / clippy-location / biome-config rulings, polyglot composition, known corpus deviations, dated tool versions | before deviating from a matrix cell; before an audit; any "why this body?" question |
| `templates/*.mise.toml`              | copy-out fragments; runtime versions and project scopes must be filled                                                                                                | scaffolding a repo, before materialization and verification                         |
| `scripts/mise-contract.ts`           | source for repository-owned checker copies; the producer repo runs its own source locally                                                                             | after every mise.toml edit; per-repo in audits                                      |
| `scripts/fmt-staged.ts`              | source for the consumer's copied `tools/fmt-staged.ts`                                                                                                                | wiring or debugging a commit gate                                                   |
| `scripts/jj-commit.ts`               | source for the consumer's copied `tools/jj-commit.ts`; `--help` lists flags                                                                                           | wiring or debugging a jj commit gate                                                |
| `scripts/jj-push.ts`                 | source for the consumer's copied `tools/jj-push.ts`; `--help` lists flags                                                                                             | wiring or debugging jj bookmark pushes                                              |
| `scripts/jj-precommit.ts`            | source for the consumer's copied helper for selected immutable snapshot bytes and candidate trees                                                                     | migrating a pre-commit consumer to jj                                               |
| `tests/forge-verification-ledger.md` | F3 artifact: fleet findings, drift baseline 2026-07-17, provenance of this skill's own claims                                                                         | reforging; auditing this skill                                                      |
