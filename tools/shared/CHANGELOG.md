# Changelog

## 0.27.0 — 2027-01-02

- Guest recovery no longer reads the use of /tmp; tmp_recover_pct is gone from the drive declaration

## 0.26.8 — 2026-12-30

- The tasks of a repository that names the shared ones by a commit can be read; its commits and pushes were all refused

## 0.26.7 — 2026-12-29

- Reading a shell command: command -v runs nothing, and the value of a flag of uv run is not the program

## 0.26.6 — 2026-12-27

- The tasks of a repository are read also where one is written as its command alone or as a list of commands.

## 0.26.5 — 2026-12-26

- The GPU sampler's service no longer looks for a Homebrew below the home folder.

## 0.26.4 — 2026-12-25

- writeFleetSession returns a Result with its named failure.

## 0.26.3 — 2026-12-24

- The percentage of a fleet session may be above 100.

## 0.26.2 — 2026-12-24

- A GPU sample stays readable when the clock is set back by a few seconds.

## 0.26.1 — 2026-12-24

- Tests get their temporary folder under its real name, so they also hold where the system's is a link, as on macOS.

## 0.26.0 — 2026-12-24

- program.ts gives `ending`, for a caller to whom every exit is an answer; a program stopped at its time limit keeps what it printed and no longer holds its caller. files.ts gives `existsNow`, `isLink` and `textIfAny`, peek.ts gives `peek` and `discard`.

## 0.25.0 — 2026-12-24

- service-manager.ts: one way to ask systemd and launchd, whose answer keeps the exit code and the reason when none came.

## 0.24.0 — 2026-12-24

- Removed the model-order judging library (model-orders) with the model-floor hook; the Codex dispatch gate no longer refuses a subagent model for its generation

## 0.23.0 — 2026-12-24

- The GPU stall desktop notification is gone: gpu-stall-notify.service and .path are removed; gpu-sampler --check still reports a recorded stall

## 0.22.4 — 2026-12-11

- Remove isValidRole from agent-name; its only caller was the removed /assign hook.

## 0.22.3 — 2026-12-11

- loadStorageHeadroom reads an optional [tmp] table with inode_warn_pct and inode_deny_pct

## 0.22.2 — 2026-11-27

- Paths follow the repository's move of topic directories under config/ (for example config/cocoindex, config/zsh).

## 0.22.1 — 2026-11-25

- Unavailable fleet sessions carry a kind (missing, invalid); readers branch on it instead of searching the reason text, and a paused GPU probe is recognised by its paused flag alone.

## 0.22.0 — 2026-11-25

- A fleet session name may be any single-line name, so a renamed session's record is written instead of dropped
- attempt.ts and the fromThrowable re-export of zod.ts are removed: Result.try / Result.tryPromise from result.ts replace them
- Error handling uses better-result instead of neverthrow
- gpu-stall-notify decides WSL through isWslDistro
- isWslDistro tells a WSL distribution from a container on the WSL kernel (/run/WSL), one answer for every caller
- no-new-bash judges a write target that names a variable set in the inherited environment at its value
- The fleet record schema gains an optional shells field; result.ts re-exports TaggedError and matchError

## 0.21.0 — 2026-11-20

- Add desktop-interop, the WSL desktop-session interop runner shared by smart-open and smart-copy

## 0.20.2 — 2026-11-08

- Preserve known fleet session names across unavailable observations.

## 0.20.1 — 2026-11-06

- Preserve the context window in fleet session records

## 0.20.0 — 2026-11-03

- add usage-level.ts: one declaration of the green/yellow/red usage thresholds

## 0.19.7 — 2026-10-31

- Add async socket discovery helpers.

## 0.19.6 — 2026-10-30

- Correct lsof normal exit signal handling for stale ref locks.

## 0.19.5 — 2026-10-30

- Remove unused shared helpers and retire unreferenced fleet update and GPU visibility modules

## 0.19.4 — 2026-10-29

- Add uncached storage measurement

## 0.19.3 — 2026-10-24

- Remove unused telemetry location and GPU denial helpers

## 0.19.2 — 2026-10-24

- Record bounded dxg wait episodes with GPU sampler probes

## 0.19.1 — 2026-10-24

- Remove unused local roster pricing helpers; retain generic cost formatting and token usage types

## 0.19.0 — 2026-10-24

- Remove retired agx worker-state schemas and retain only telemetry path resolution

## 0.18.4 — 2026-10-23

- Resolve legacy ledger reads under the unified state directory.

## 0.18.3 — 2026-10-23

- Bound config inspections and preserve operational timeout diagnostics
- Wait for repository config reads and report command failures with exit details

## 0.18.2 — 2026-10-23

- Resolve repository policy and retired-file refusal only from the main checkout trunk

## 0.18.1 — 2026-10-23

- Generalize consumer identifiers in fixtures and source comments

## 0.18.0 — 2026-10-23

- Add strict repository verify.always configuration with layered replacement
- Return validated workspace ready and keep settings from agx config

## 0.17.0 — 2026-10-23

- Add one trunk-policy and main-checkout local agx configuration reader.

## 0.16.1 — 2026-10-23

- Remove the unused workspace policy reader and workspace exclusion key.

## 0.16.0 — 2026-10-23

- Add shared Jev endpoint resolver with legacy variable rejection

## 0.15.7 — 2026-10-22

- Record bounded local process identity with ordinary GPU samples

## 0.15.6 — 2026-10-20

- Separate validated Codex creation metadata from explicitly verified native runtime cwd

## 0.15.5 — 2026-10-20

- Add bounded exact Codex rollout identity and settings reader with fallback-compatible fleet refresh

## 0.15.4 — 2026-10-19

- Notify the owner desktop once per recorded GPU stall through a systemd path watcher

## 0.15.3 — 2026-10-19

- Fix GPU slot inventory PID column and refresh reasoned paused samples on inventory errors

## 0.15.2 — 2026-10-19

- Record fresh GPU sampler state during admitted-job pauses

## 0.15.1 — 2026-10-19

- Pause GPU sampling while admitted GPU slots are held

## 0.15.0 — 2026-10-19

- Add schema 1 fleet session handoff parsing, reasoned unavailable reads, and atomic writes.

## 0.14.1 — 2026-10-19

- Expose gpu-sampler as a PATH command

## 0.14.0 — 2026-10-19

- Add schema 1 fleet session handoff with atomic publication and shared Stop snapshot rows

## 0.13.1 — 2026-10-19

- Add a read-only GPU recovery check and WSL stall runbook

## 0.13.0 — 2026-10-19

- Share the tool, object, finding and remedy diagnostic record schema

## 0.12.1 — 2026-10-18

- Require consecutive probe misses before recording a GPU stall

## 0.12.0 — 2026-10-17

- Move the single Jev transport client into shared for agx-run and jex.

## 0.11.5 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.11.4 — 2026-10-17

- Centralize NVIDIA sampling behind one owner with persistent cooldown and read-only consumers.
- Recover GPU sampler locks only after owner and driver absence are verified, with concurrent reclaimers serialized.

## 0.11.3 — 2026-10-17

- Add the shared lowercase hyphenated slug validator and repair suggestions

## 0.11.2 — 2026-10-16

- Add fail-closed read-only command isolation for bounded VCS inspection.

## 0.11.1 — 2026-10-16

- Read Codex account usage across sessions and recover events beyond bounded tails

## 0.11.0 — 2026-10-16

- Expose exact heredoc content and shared shell-write ratchet for hook and commit-gate enforcement.

## 0.10.2 — 2026-10-16

- Repair owner access on test temp directories before teardown; warn with the path if removal fails.

## 0.10.1 — 2026-10-16

- Replace workspace path non-null assertion with defined string slicing.

## 0.10.0 — 2026-10-16

- storage-headroom: guestPressure, loadGuestDrive and an episode ledger decide when guest / or /tmp queues guest-capacity-recover.service

## 0.9.0 — 2026-10-15

- Add agent-name: the one format and parser for agent session names, <project-slug>-<role>_<id> (hyphenated project slug, one underscore between role and id)

## 0.8.0 — 2026-10-15

- Add the bun test preload that gives every test process its own TMPDIR under one per-run parent, removed at the end of the run and swept by the next run after a kill.

## 0.7.0 — 2026-10-14

- Own shared Bash syntax parsing and hook path resolution, including shell-safe quoting.
- Separate dependency-free value readers from the JSON codec so decision modules need not load the codec bundle.

## 0.6.0 — 2026-10-11

- Add a shared GPU-tool visibility diagnostic for explicit GPU requests.

## 0.5.0 — 2026-10-11

- Add a reusable stderr progress adapter over pinned `@clack/prompts` 1.8.1 taskLog groups, with concurrent status rows, injected clocks/output, plain fallback, counters, rates, optional ETA, and idempotent cleanup.

## 0.4.6 — 2026-10-10

- Own the progress-sidecar contract, including optional `turns`: strict writer validation and a reader that validates known fields while discarding unknown additions.

## 0.4.5 — 2026-10-10

- Add bounded-tail and line-streaming helpers for JSONL readers.

## 0.4.4 — 2026-10-10

- Extend active markers with run phase, vendor session, final cost and final worker usage for post-exit statusline rows.

## 0.4.3 — 2026-10-10

- Format known positive USD costs to cents and retain `<$0.01` for positive sub-cent amounts; zero and unknown values keep their prior behavior.

## 0.4.2 — 2026-10-10

- Own the strict agx active-marker writer contract, its forward-compatible reader schema, and shared malformed-versus-unreadable classification.

## 0.4.1 — 2026-10-10

- Add bounded, locked, atomically persisted GPU samples with zod parsing, WSL executable discovery, jittered 10–20 s sampling, and 15/60-minute estimates. Discard corrupt history and retain at most two hours.

## 0.4.0 — 2026-10-09

- Share roster row price lookup and Codex token cost calculation across tools.

## 0.3.0 — 2026-10-08

- Added shared storage-headroom threshold loading, assessment, and statfs measurement, plus a
  directory lock that queues behind live holders and takes over stale locks.

## 0.2.0 — 2026-10-07

- Added `src/decode.ts` (the tests' zod-first `decoded` / `decodedJson`, moved from `agents/hooks/tests/decode.ts`, which re-exports it) so a tool's tests need not import `agents/`.

## 0.1.0 — 2026-10-07

- Created from `agents/hooks/{zod,attempt,typesafe-key,narrow}.ts` and `smart-open/sockets.ts`.
