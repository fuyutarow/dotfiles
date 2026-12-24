# Recipes — per-language verb bodies, provenance, and rulings

> **Snapshot**: 2026-07-17 (tool versions of record: mise 2026.7.5 · bun 1.3.14 · biome 2.5.3).
> **Scope**: WHAT command each verb runs per language, WHY (provenance per cell), and the house
> RULINGS where the owner skill and the corpus disagree. The verb contract, grammar, and gate are
> owned by `SKILL.md` — never re-argued here. Tool CHOICE per language is owned by the
> `writing-<lang>` skills and `compiling-latex` — cells cite them; a cell is never a licence to
> skip the owner when the language question itself is in play.
> Fast-moving tool facts live ONLY in this dated file — a tool version or flag in SKILL.md is a bug.

## §0 Provenance grades (per cell, assigned at harvest 2026-07-17)

| Grade | Meaning |
|---|---|
| **skill-endorsed** | the owner `writing-<lang>` skill states the command/flag |
| **corpus-observed** | converged practice in ≥2 of the 5 house repos (beateater · correo · consumer repository · xoria · dotfiles) |
| **probe-verified** | flag semantics confirmed live via `--help` at snapshot date |
| **synthesized** | no precedent existed; constructed from probes — lowest grade, re-verify on first real use |
| **ruling** | house decision where sources conflict — engineered, not measured |

## §1 Julia

| Verb | Body | Grade |
|---|---|---|
| setup | `julia --project=. -e 'import Pkg; Pkg.instantiate(); Pkg.precompile()'` | skill-endorsed (writing-julia references/setup.md verbatim) |
| fmt | `julia --project=. -m Runic --inplace .` | corpus-observed ×3 (tool = skill-endorsed, exact CLI corpus-only) |
| fmt:check | `julia --project=. -m Runic --check .` | corpus-observed ×3 |
| lint | see RULING below | — |
| test | `julia --project=. -e 'using Pkg; Pkg.test()'` | corpus-observed (beateater); see RULING |
| up | `julia --project=. -e 'using Pkg; Pkg.update()'` | corpus-observed ×2 (beateater copied consumer repository verbatim; skill silent) |

**RULING — lint has two declared tiers.** writing-julia's JG2/JG3 demand Aqua `test_all` +
ExplicitImports + JET as three distinct artifacts; consumer repository implements all three (`lint:aqua` /
`lint:imports` / `lint:jet`). beateater/xoria instead alias `lint` → `fmt:check` and say so in the
task description (「JET/Aqua等の追加は依存最小方針により見送り」). Both are legal states:
**starter** (fmt:check reuse, deferral WRITTEN in the description) for pre-package exploratory
repos; **full** (the three dedicated tasks) once `src/` is a real package. A silent starter — no
written deferral — is drift, not a tier.

**RULING — NOTEBOOK-JULIA: a notebook repo's Julia root is `packages`, not `.`.** The class is
`keeping-research-notebooks` homes §0's predicate. The workspace root has no deps, so Runic runs from
a named shared env that the repo's own `setup:runic` task creates.

| Verb | Notebook body |
|---|---|
| `setup` | depends `setup:runic`; run `julia --project=packages -e 'import Pkg; Pkg.instantiate(); Pkg.precompile()'` |
| `setup:runic` | `julia --project=@runic -e 'import Pkg; Pkg.add("Runic")'` |
| `fmt:julia` / `fmt:check` | `julia --project=@runic -m Runic --inplace packages` / `--check packages` |
| `fmt:staged` | `--tool 'jl=julia --project=@runic -m Runic --inplace' --exclude '<records-store root>/**'` |
| `test`, before the first member | `run = "echo '<no member yet>'"`, exit 0 |
| `test`, from the first member | `depends = ["test:<Name>", ...]`; the first member replaces the `run` body |
| `test:<Name>` (`<Name>` without `.jl`) | `julia --project=packages/<Name>.jl -e 'import Pkg; Pkg.test()'` |
| `lint:aqua` / `lint:imports` / `lint:jet` | `julia --project=packages/<Name>.jl packages/<Name>.jl/test/<check>.jl`, one per member |
| `up` | `julia --project=packages -e 'import Pkg; Pkg.update()'` |

A backtrace after a sibling gate failed in the same `mise run check` is mise's SIGTERM, not a test fault.

**RULING — test's token must resolve even when the suite is blocked.** Three observed shapes:
plain `Pkg.test()` (beateater, the default); direct smoke script (xoria's
`julia --project=poc poc/test/smoke.jl`, legal for poc-shaped repos); blocked-with-pointer (consumer repository:
body prints the focused `test:*` menu and `exit 2`). The consumer repository shape is the sanctioned way to
retire an expensive suite: the TOKEN stays resolvable, the body becomes a signpost. Deleting the
task instead is a contract violation the gate will catch.

## §2 Rust

| Verb | Body | Grade |
|---|---|---|
| setup | *(may be waived when Cargo resolves dependencies at build)* | the waiver does not exempt task runtimes from RUNTIME-DECLARED |
| fmt | `cargo fmt --all` | skill-endorsed ("fmt is not negotiable") + corpus |
| fmt:check | `cargo fmt --all -- --check` | skill-endorsed + corpus |
| lint | `cargo clippy --workspace --all-targets -- -D warnings` | scope-corrected 2026-09-23; default features; see RULING |
| test | `cargo test --workspace` | scope-corrected 2026-09-23; see RULING |
| up | `command -v cargo-upgrade \|\| cargo install cargo-edit; cargo upgrade --incompatible allow; cargo update` | corpus-observed (correo; skill silent — cargo standard `update` moves only Cargo.lock, cargo-edit moves the Cargo.toml requirements) |

**RULING — clippy denial location.** writing-rust prefers `[workspace.lints.clippy]` in
Cargo.toml (CLI/env denial "doesn't compose across a workspace"). The task keeps `-D warnings`
until the repo adopts the table; on adoption, drop the flag from the task in the same edit —
carrying both is redundancy, not safety.

**RULING — scope and runner.** `writing-rust` RG5 owns package, target, feature and test-mode coverage.
This starter covers one workspace with default features, including members beside a root package.
Keep a narrower existing scope when intentional; label it and wire the remaining required scopes separately.
Add valid feature combinations and separate workspace/simulator tasks from the RG5 scope table.
The template does not assume `--all-features` is a valid or complete matrix.
With nextest, wire the companion doctest command over the same package/feature scope.
Tool requirements and native prerequisites also precede any setup waiver.

**RULING — mise vs xtask.** writing-rust's project reference names `xtask` "the Rust-native
pattern" for repo dev tasks, with mise as one alternative. House repos standardize on mise — the
muscle-memory contract is cross-language and xtask cannot serve non-Rust cells. An xtask binary
remains legitimate INSIDE a task body (`run = "cargo xtask codegen"`) for Rust-heavy automation;
the contract verbs still resolve via mise. Reciprocal note landed in writing-rust (same commit).

## §3 Python (uv-managed project)

| Verb | Body | Grade |
|---|---|---|
| setup | `uv sync` (CI: `uv sync --locked`) | skill-endorsed (writing-python §uv table) + probe-verified |
| fmt | `uv run ruff format` | skill-endorsed (the "highest-leverage single action" line) |
| fmt:check | `uv run ruff format --check` | skill-endorsed + probe-verified (`--check` = report-only exit 1) |
| lint | `uv run ruff check` | skill-endorsed ("no --fix in CI") |
| test | `uv run pytest` | skill-endorsed (PG4) + corpus (beateater oracle:test shape) |
| up | `uv lock --upgrade && uv sync` | skill-endorsed ("only `uv lock --upgrade` moves it") + probe-verified; two-step is inherent — lock moves pins, sync materializes |

Boundary condition (consumer repository precedent): a NON-uv-managed `scripts/` dir in a Julia-primary repo may
run bare `ruff` installed via brew — writing-python's `uv run` prefix rule is scoped to genuinely
uv-managed projects (no pyproject.toml/uv.lock → nothing to pin against). Declare which side the
repo is on in the task description.

## §4 TypeScript / JS (bun-managed)

| Verb | Body | Grade |
|---|---|---|
| setup | `bun install --frozen-lockfile` | corpus-observed (consumer repository) + probe-verified |
| fmt | `bun fmt` | corpus-observed 2026-12-23 (three repositories; Bun >= 1.5.0) |
| fmt:check | `bun fmt --check` | corpus-observed 2026-12-23 |
| lint | `bun lint` | corpus-observed 2026-12-23; rules, levels and type check are settings (`configuring-typescript-projects`) |
| test | `bun test` | corpus-observed (dotfiles test:hooks) + probe-verified |
| up | `bun update --latest` | probe-verified 2026-12-23: with exactly pinned versions plain `bun update` moves only indirect dependencies |

**RULING — fmt/lint separation.** fmt and lint stay separate tasks, same split as ruff and rumdl. `fix` applies the
linter's safe fixes and then formats. **RULING — config home.** Rules live in the shared file that `.oxlintrc.json` extends,
never in task flags. Biome was the tool of this section until 2026-12-23; no repository of the three uses it any more.

## §4b Markdown — the cross-cutting cell (every repo)

| Verb | Body | Grade |
|---|---|---|
| fmt:md | `rumdl fmt` (config = `.rumdl.toml`) | corpus-observed ×4 (beateater · consumer repository · xoria · dotfiles — the one cell every repo shares) |
| lint:md | `rumdl check` | corpus-observed ×4; structural-defects-only configs keep the gate green at adoption |

No owner skill exists for Markdown tooling — the corpus convergence IS the authority here;
`.rumdl.toml` scoping (exclude machine-owned/sealed docs) is per-repo judgment.

## §5 TeX — defer to `compiling-latex`

TeX leaf tasks are owned wholesale by `compiling-latex` (its `assets/mise-latex.toml` template:
`latex:setup` / `latex:fmt` / `latex:fmt:check` / `latex:lint` / `latex` / `latex:check` /
`latex:clean` / `latex:distclean`). Repo-level wiring of `latex:check` into `check` follows
SKILL.md's TeX line — leaf graph theirs, repo verb ours.

## §6 Polyglot composition

Obtain manifest roots and manager scopes from `wiring-repositories` before writing task bodies.
Repository verbs are depends-only aggregates; each leaf selects its manager and working directory.
Keep a manager-specific update independently invocable so users can choose which lockfile changes.

| Repository topology | Task wiring |
|---|---|
| Julia root, Rust subtree | Julia leaves use its project root; Rust leaves select the subtree manifest/cwd |
| Peer Cargo and pnpm roots, as in Tauri | Rust and JS leaves may both use repository root; each invokes its own manager |
| Multiple Cargo workspaces | One named leaf per required workspace/mode; aggregate the declared coverage |

For formatting, pair `fmt:rust` with `fmt:rust:check` and `fmt:ts` with `fmt:ts:check`.
Repository `fmt` and `fmt:check` depend on their respective leaves, with no command bodies.
The copy-out polyglot template illustrates a Julia/Rust subtree layout; its paths are not universal.
Apply grammar rule 3 when adopting gates; it owns inclusion in `check`.
Keep cross-cutting hygiene names under the existing reserved namespace.

## §7 Known corpus deviations left standing (2026-07-17)

Recorded so an audit doesn't re-discover them as news; fixing them is repo work, not skill work:

- dotfiles: RESOLVED 2026-09-22 for the HARD tokens (`fmt:check`/`test`/`check` exist; the two
  body FAILs were cleared). Hyphen names remain WARN: `cc:install-mcp`, `install:ai-clis`,
  `lint:harness-scope`, `lint:skills-*`. `hook:*` names are exempt (§8).
- xoria: missing `up`/`u` — the 2026-07-17 incident (`m up` → no task found) that forged this skill.
- correo: no aliases beyond `f`; no `setup` (waivable by design).
- consumer repository: aliases `l`/`t`/`c` missing; harness/ Rust crate has no clippy/test task (gap vs both
  writing-rust RG2/RG3 and correo's quartet).

## §8 Running tasks from a git hook — three mise facts (measured 2026-09-22, mise 2026.9.12)

SOLE home of these facts. The hook SHAPE (shim -> `hook:<event>`, gate tasks depends-only over
contract verbs) is `wiring-repositories` HOOK-1; this section only says how mise behaves there.

| Fact | Consequence | Measured |
|---|---|---|
| `mise run a b` passes `b` as an ARGUMENT to `a`; only `:::` starts a second task | a hook written `mise run fmt:check lint` never lints and exits 0 | subtask listing of the run: only `fmt:*:check` ran |
| `raw = true` connects the task to the caller's stdin | the only way git's pre-push ref list reaches the check through `mise run` | a raw task running `cat` echoed the piped ref line |

### `fmt:staged` — the commit-time formatter (2026-09-25)

J1 (2026-10-08): under `PRECOMMIT_VCS=jj`, this verb verifies selected immutable snapshot
bytes in a temporary candidate tree and refuses changes with a format-and-retry instruction.
It never stages or invokes Git in jj mode. The consumer variables and candidate-tree rule live
in [SKILL.md](../SKILL.md#j1-pre-commit-interface--dotfiles-research project store).
The measured Git-index cases below remain the `TODO(J1)` migration fallback.

| Fact | Consequence | Measured |
|---|---|---|
| A whole-tree `fmt:check` in the commit gate reads every session's worktree | any session's unstaged or untracked WIP refuses every session's commit | research project 2026-09-25: 4 blocks across ~20 sessions, 10–20 min each |
| Re-adding a whole partially staged file commits its unstaged hunks | `fmt:staged` REFUSES such a file untouched | dotfiles 2026-09-22 (`wiring-repositories` ledger §9) |
| `git commit -- <paths>` runs the hook against a temporary index (`GIT_INDEX_FILE`) | re-stage with `git add` from the hook's own environment | `tests/fmt-staged.test.ts`, real commit |
| Bare `rustfmt` parses as edition 2015 | pass `--edition` = the Cargo.toml edition | `rustfmt 1.9.0`: `async fn` → E0670 without it |
| `rustfmt` follows out-of-line `mod` children beyond the files it is given | `fmt:staged` FAILs naming any changed file outside the staged set, and stages none | by construction; the stray guard is tested |

Naming: `hook:<event>` repeats git's hook file name verbatim (githooks(5)), hyphen included.
`mise-contract.ts` exempts exactly those names from the hyphen WARN; `hook:my-thing` still warns.

## §9 Where the rules of the task graph come from

Forging incident (2026-07-17): `m up` (= `mise run up`) died in xoria — the one workspace repo
with no `up` task. The convention existed only as hand-copied header comments across five
mise.tomls (「命名規則(consumer repository/correoと同一)」…), with no SSOT and no gate — exactly the drift this
skill now closes.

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
declared under the first rule, moving a body to a file under `tools/` costs nothing — mise provisions it.
