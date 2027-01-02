# Changelog

## 2.2.1 — 2027-01-02

- The tmpfs target also frees stale folders of a /tmp that is on the disk

## 2.2.0 — 2026-12-29

- A protected entry may end with *, for the folders of /tmp that only their owner cleans

## 2.1.3 — 2026-12-29

- A running ssh-agent no longer keeps every idle folder of /tmp from being cleaned; the agent's own folder is kept

## 2.1.2 — 2026-12-26

- plan vhdx prints wsl --manage --compact, and says that nothing else frees C: on a disk that is not sparse

## 2.1.1 — 2026-12-25

- A lock that another process holds, and a run that reaches its deadline, are failures with a name.

## 2.1.0 — 2026-12-24

- The builds target is gone: it freed 1.8 GiB in 28 days and walked the whole home folder. The guard of project dependencies and of installed tools stays.

## 2.0.2 — 2026-12-24

- The search for build output writes its cursor once a second instead of after every folder, and a folder removed meanwhile is no failure.

## 2.0.1 — 2026-12-24

- A path that cannot be looked at is no longer taken for one that is not there.

## 2.0.0 — 2026-12-24

- Four targets that free space and the plan for the WSL disk remain; recover, delete, apply, wrap and eleven targets nobody ran are gone

## 1.13.3 — 2026-12-24

- Targets no longer treat a file they cannot read as absent: they keep or ask instead of deleting, forgetting or skipping silently

## 1.13.2 — 2026-12-24

- An unreadable path is no longer taken for a missing one: protected roots, store markers, burial records, foreground waiters, pgrep, brew, transcripts and graveyard roots that cannot be looked at now refuse, wait or fail instead of going on.

## 1.13.1 — 2026-11-27

- Paths follow the repository's move of topic directories under config/ (for example config/cocoindex, config/zsh).

## 1.13.0 — 2026-11-25

- Error handling uses better-result instead of neverthrow
- Remove the disk command family (the disk bin and its src/disk-*.ts modules, tests and docs); the disk-reclaim bin and every unattended path are unchanged.
- WSL is decided by isWslDistro in the system and vhdx targets and the host-return snapshot, so a container on the WSL kernel is plain Linux

## 1.12.35 — 2026-11-10

- Checkpoint bounded build discovery and return partial candidates for safe reclamation.

## 1.12.34 — 2026-11-10

- Resume bounded clean and builds runs after the interrupted candidate; defer run sizing.

## 1.12.33 — 2026-11-10

- Avoid sizing busy caches and protected build directories during recovery.

## 1.12.32 — 2026-11-08

- workspace-gc: drop the --legacy option, which agx 9.0.0 removed; it is no longer accepted or offered in usage

## 1.12.31 — 2026-11-08

- rip-expire and purge estimate burial time of unrecorded graveyard entries from ctime, reported as estimated

## 1.12.30 — 2026-11-08

- workspaces plan: bound judgement scans, size walks and workspace discovery by a declared time budget; a bounded result is an explicit ASK row or lower-bound size, and the plan reports itself incomplete

## 1.12.29 — 2026-11-08

- Discover and expire foreign rip graveyards in workspace and state roots.

## 1.12.28 — 2026-11-05

- plan vhdx reports the named WSL distro's VHDX, its reclaimable gap, and the operator step, and names plan-only candidates on stderr instead of printing nothing

## 1.12.27 — 2026-11-05

- ccc-index-db resolves the index DB root from the one declaration cocoindex/db-root (~/.local/share/cocoindex-code/db), outside the deletable ~/.cache

## 1.12.26 — 2026-11-04

- Refuse concurrent planning scans and recover automatically when a planner exits

## 1.12.25 — 2026-10-31

- Make bounded graveyard inspection asynchronous.

## 1.12.24 — 2026-10-31

- Use asynchronous filesystem and Homebrew probes for path protection.

## 1.12.23 — 2026-10-31

- Read the agx run inventory once per workspace plan.

## 1.12.22 — 2026-10-31

- Use asynchronous filesystem operations during tree removal.

## 1.12.21 — 2026-10-31

- Use asynchronous filesystem operations for Rust target discovery.

## 1.12.20 — 2026-10-31

- Use asynchronous filesystem operations for audit tree sizing
- Use asynchronous filesystem traversal for audit discovery

## 1.12.19 — 2026-10-31

- Make toolchain target filesystem and process probes asynchronous

## 1.12.18 — 2026-10-30

- Correct action deadline test expectations

## 1.12.17 — 2026-10-30

- Handle disappearing scan entries and batch tmpfs plan checks

## 1.12.16 — 2026-10-30

- Plan selected targets and report unavailable adapters per target

## 1.12.15 — 2026-10-30

- Preserve completed timer actions in receipts on cancellation.

## 1.12.14 — 2026-10-30

- Report completed deletions when a run is cancelled.

## 1.12.13 — 2026-10-29

- Add owner-approved judgment target to disk free
- Enable bounded purge through disk free targets
- Enable guarded rip-expire actions through disk free targets
- Enable measured workspace reclamation through disk

## 1.12.12 — 2026-10-29

- Preview target preflight verdicts without acting

## 1.12.11 — 2026-10-29

- Enable safe ccc index DB reclamation through disk free

## 1.12.10 — 2026-10-29

- Enable scratch target reclamation through disk free

## 1.12.9 — 2026-10-29

- Add bounded tmpfs reclamation to disk free targets

## 1.12.8 — 2026-10-29

- Enable guarded builds reclamation through disk free targets

## 1.12.7 — 2026-10-29

- Enable bounded toolchains reclamation through disk free
- Make toolchain process checks injectable for parity verification
- Report retained toolchain versions with reasons

## 1.12.6 — 2026-10-29

- Enable bounded disk free targets rust with legacy refusals

## 1.12.5 — 2026-10-29

- Enable measured clean target through disk free

## 1.12.4 — 2026-10-29

- Enable measured disk free for mise config metadata

## 1.12.3 — 2026-10-29

- Add guarded recoverable move paths
- Report unavailable move paths per item

## 1.12.2 — 2026-10-29

- Report records refusals while the acting adapter is unavailable

## 1.12.1 — 2026-10-29

- Add bounded read-only path planning to disk

## 1.12.0 — 2026-10-29

- Add disk command family

## 1.11.3 — 2026-10-29

- Preserve deadline outcome and phase when reading receipts

## 1.11.2 — 2026-10-29

- Avoid repeating build discovery during candidate rechecks

## 1.11.1 — 2026-10-29

- Stop tree removal on cancellation or foreground lock yield

## 1.11.0 — 2026-10-29

- Stop locked runs at a cooperative deadline and record the phase.

## 1.10.4 — 2026-10-28

- Yield builds runs to foreground reclaim waiters

## 1.10.3 — 2026-10-28

- Match configured delete roots by whole path segment and allow launcher oracle subtrees

## 1.10.2 — 2026-10-27

- Fix fractional graveyard age cutoffs in milliseconds

## 1.10.1 — 2026-10-27

- Return graveyard age policy load failures as named outcomes

## 1.10.0 — 2026-10-27

- Expire deregistered ccc index database artifacts after the collection TTL

## 1.9.2 — 2026-10-27

- Wait for reclaim locks within the recovery deadline and yield expiry to capacity requests

## 1.9.1 — 2026-10-27

- Accept the declared collection policy in the strict engine config loader.

## 1.9.0 — 2026-10-27

- Add typed collection policy loader for graveyard age and cache TTL rules

## 1.8.0 — 2026-10-26

- Add goal-based graveyard recovery by measured mount availability

## 1.7.0 — 2026-10-26

- Drain expired graveyard payloads with bounded concurrent unlinks, pressure-scaled budgets and stderr progress

## 1.6.0 — 2026-10-26

- Prune dead mise config records and report counts

## 1.5.6 — 2026-10-26

- Read complete agx run inventory before workspace reclamation

## 1.5.5 — 2026-10-24

- Remove unused busy directory scan and process type re-export

## 1.5.4 — 2026-10-24

- Bound disk:free by its time budget instead of entry count and report partial payload deletions

## 1.5.3 — 2026-10-24

- Reserve disk:free entry budget for eligible payloads and avoid walking undo-protected trees

## 1.5.2 — 2026-10-24

- Yield the background expiry lock to a waiting disk:free

## 1.5.1 — 2026-10-24

- Use the shared graveyard process rule for disk:free

## 1.5.0 — 2026-10-24

- Add disk:free to free graveyard space on demand without breaking the undo window

## 1.4.11 — 2026-10-24

- Preserve the absolute rip undo window across reclaim paths

## 1.4.10 — 2026-10-23

- Preserve workspaces until their runs are judged and accepted changes land

## 1.4.9 — 2026-10-23

- Use neutral workspace and process fixtures

## 1.4.8 — 2026-10-23

- Report foreign-owned rip-expire entries as named skips while preserving removal failures.

## 1.4.7 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 1.4.6 — 2026-10-16

- Expire rip payloads incrementally within a two-minute work budget, retaining partial progress and avoiding a full graveyard census before deletion.

## 1.4.5 — 2026-10-16

- Allow deleted graveyard payloads to expire regardless of process-use evidence while retaining other deletion guards.
- Expire rip payloads by record time above the graveyard size cap, including fresh nested entries and native rip timestamps.

## 1.4.4 — 2026-10-16

- Bound unattended rip expiry by the doctor 10 GiB ceiling, expiring oldest entries first even before 24 hours.

## 1.4.3 — 2026-10-16

- Update CLI test config fixtures to use the regenerable cache policy derived from .gitignore.

## 1.4.2 — 2026-10-16

- Restore owner access during read-only fixture teardown and align CLI fixture declarations with the current schema.

## 1.4.1 — 2026-10-16

- Replace non-null assertions with checked values in delete, host planning, and regression tests.

## 1.4.0 — 2026-10-16

- The rip graveyard is a declared delete root: delete graveyard subtrees while retaining uid, live-process, protected-path and filesystem checks, and allow already-deleted repo stores. Process tmpfs and expired graveyard subtrees small-first with --only scoping, candidate-local rechecks, stage-wide liveness snapshots and constant mount measurements. Avoid quadratic cross-target ownership comparisons. Verify cumulative 100k tmpfs candidates and 1M graveyard files in disk-backed batches below 100k entries, with explicit wall-clock bounds and finally cleanup.

## 1.3.4 — 2026-10-15

- Read regenerable repository paths from the root `.gitignore` declaration so disk-reclaim and Git share one cache list.

## 1.3.3 — 2026-10-15

- Keep user-session dbus and gnupg paths and accept --no-progress for apply

## 1.3.2 — 2026-10-14

- Reclaim stale, owned tmpfs directories regardless of naming convention, using one bounded ownership, age and sizing walk; keep protected, open and fresh trees safe and report incomplete scans as ASK.
- Keep both main and worker scan caches under XDG cache storage with a 2,048-entry eviction cap, and remove cache and audit/purge test fixtures after their suites.

## 1.3.1 — 2026-10-14

- Bound rip graveyard size scans to 40 seconds and report incomplete measurements as conservative lower bounds.

## 1.3.0 — 2026-10-13

- Invalidate workspace classification caches when the regenerable-tool-cache policy changes, including changes back to a more restrictive policy.
- Allow progressing plans to finish regardless of elapsed time; stop only stalled tree scans, and count metadata probes as progress.

- Reuse per-root scan measurements and discovery results with shallow metadata change keys; refresh process/session safety and bypass caches for run-time revalidation.
- Report target timing and cache activity, and stop worker scans without advancing counters or metadata probes.
- Skip unreachable Windows hosts after one five-second SSH probe instead of waiting ninety seconds.
- Drain large plan output before exiting so coordinators receive a complete document.

## 1.2.1 — 2026-10-12

- Discover legacy graveyard-* directories on tmpfs/ramfs and permanently purge them in the blind tier, reporting bytes and inode entry counts.

## 1.2.0 — 2026-10-12

- Add tmpfs usage reporting, safe stale temporary-directory cleanup, and verified relocation of RAM-backed rip graveyards.

## 1.1.5 — 2026-10-12

- Treat rumdl, Ruff, pytest, mypy, and node_modules tool caches as regenerable workspace content.
- Frame Windows PowerShell script transfer as one base64 line rather than waiting for SSH stdin EOF; bound the read-only probe to 90 seconds with a 10-second SSH connection timeout.
- Report the current SSH/PowerShell step on stderr and name the last step on timeout, without emitting partial candidate records.
- Preserve PID, comm, and executable identity for unknown unreadable same-uid processes; keep their conservative ASK verdict.
- Report allocated Windows VSS shadow storage as owner-only ASK records; never apply it, including with approval flags.
- Declare sccache and Homebrew caches REGENERABLE and keep them while their tools are running.

## 1.1.3 — 2026-10-12

- Summarize `--yes` results for humans, log one final per-path outcome as JSONL, and refuse contradictory duplicate plan records before acting.

## 1.1.2 — 2026-10-12

- Handle SIGINT and SIGTERM promptly, stop active scan workers and SSH probes, and finish only the current deletion item before reporting what was removed; a second interrupt forces exit.

## 1.1.1 — 2026-10-12

- Keep reclaiming healthy targets when workspace listing or the Windows host probe fails; report each failed target and exit 1 when any target fails.
- Skip only unreadable workspace stores, preserve healthy workspace candidates, and finish progress output cleanly after target failures.

## 1.1.0 — 2026-10-11

- Emit Windows host levers as JSONL records with allocated SizeOnDisk bytes, including Windows Update, crash dumps, tool caches, and owner-only system items.
- Fail with the SSH/PowerShell step and captured output when the Windows probe fails or returns no usable data.
- Keep remote Windows records out of local apply unless a local fingerprint exists.

## 1.0.0 — 2026-10-11

- Add the JSONL candidate record pipeline with per-record fingerprint and liveness revalidation.
- Collapse mise entrypoints to reclaim and reclaim:yes.
- Measure Windows host allocation and keep off-TTY progress silent.

## 0.6.0

- Add blind-tier expiry for rip graveyard entries older than the configured 24-hour retention; XDG Trash remains owner-only.
- Restore owner write permission on read-only directories before purging, so mode-500 graveyard trees can be removed.
- Read the shared RIP_GRAVEYARD location instead of assuming rip's RAM-backed /tmp default.

## 0.5.1 — 2026-10-11

- Classify exact `sshd`, `sshd-session`, and `(sd-pam)` proc identities as expected unreadable
  privilege-boundary processes, using comm or executable basename while preserving unknown
  status for every other unreadable same-uid process.

## 0.5.0 — 2026-10-11

- Render concurrent progress with shared Clack taskLog groups on stderr; collapse finished rows, retain scan counters across heartbeats, show rates and known deletion ETAs, and finalize the region on errors and signals.
- Keep CI, pipes, dumb terminals, and JSON output free of terminal escape codes; add a final human summary table without changing the JSON plan schema.
- Aggregate unreadable live-process probes by cause, classify expected permission boundaries, identify affected ASK targets, and expose per-probe details with `--verbose`.
- Avoid probing sudo outside WSL and prevent Bun cache command output from interrupting the progress region.
- Keep preflight and later tasks in one region and deliver counters during synchronous directory-size walks.
- Exclude expected same-uid non-dumpable process EACCES from in-use uncertainty after identity revalidation; preserve readable positive use and show allocated workspace bytes for ASK and KEEP rows too.

## 0.4.3

- Cache a capped list of safe blind-tier plan candidates for actionable storage-headroom denials.
- Report WSL guest free-space change separately from Windows C: free-space return, including the lazy sparse-VHDX and offline-compaction note.

## 0.4.2

- Restrict the Windows winget-cache cleanup root to `%TEMP%\WinGet`, excluding installed portable packages and links under `%LOCALAPPDATA%\Microsoft\WinGet`.

## 0.4.1

- Run Windows host PowerShell probes from a temporary script file over SSH and ignore WSL registry entries without a BasePath, preserving the C: measurement.
- Detect WSL in non-interactive SSH shells through procfs when `WSL_DISTRO_NAME` is absent.
- Resolve same-uid executable, open-file, and mapped-file paths independently from environment-based session liveness.

## 0.4.0

- Report every discovered `target/` directory in the Rust tier with its size and a RECLAIM, KEEP, or ASK verdict; recency now orders rows instead of hiding them.
- Tie Rust target KEEP decisions to same-uid build processes that use that workspace or target, and ask when process state is unreadable or the repo has a live session.
- Show `incremental/` as a separate sized row when target liveness requires an operator decision.
- Keep a containing workspace protected while deciding its Rust target independently in the Rust tier.

## 0.3.1

- Allow purging recent graveyard entries below the shared host deny line with `--under-pressure`, while preserving live, locked, and 10-minute undo-window entries; record headroom and the flag in receipts.

## 0.3.0

- Render bounded scan and delete progress with TTY redraws or rate-limited plain lines, and connect disk-reclaim mise tasks directly to the terminal.
- Scan independent targets concurrently and remove preflight-approved trees with a bounded unlink/rmdir work queue.
- Refuse an entire tree before deletion when traversal finds an ownership, filesystem, immutable-flag, or protection failure.

## 0.2.2

- Fix a workspace plan failing schema validation (exit 2) when a live same-uid cwd was found alongside an unreadable same-uid process (e.g. `systemd --user` on a shared host): the positive in-use fact now yields KEEP with a definite "not in use" failure, and the unreadable process is still reported in its detail. An unreadable process with no positive fact remains ASK, never idle.

## 0.2.1

- Resolve the process root in one place and report unavailable process scans explicitly; all mutating paths remain fail-closed when idleness cannot be established.
- Canonicalize test roots from the real system temp directory so macOS `/var` aliases do not trigger the real-path safety refusal.
- Keep the Linux full-suite process-scan race under investigation.

## 0.2.0

- Refuse mutating run and approved delete commands from agent-dispatch workers unless HOME or reclaim state is isolated under a system tmp directory.

### Known issues

- On Linux, the independent predicate suite has an intermittent refusal-side failure under full-suite runs (under-lock recheck / process-scan race). Root cause remains under investigation; reproduce and fix on a Linux host.

## 0.1.0

- Scaffold plan/run, targets, headroom, receipts, and the compatibility wrap command.
- Validate reclaim.plan/1 and receipt v1/v2 models; record v2 action receipts.
- Reuse the shared directory lock and storage policy; recheck candidates under the lock.
- Register all twelve targets, including workspaces before scratch in the blind tier.
- Rename the CLI to `disk-reclaim` and add guarded owner-approved deletion with v2 receipts.
- Move the standalone read-only headroom command to `tools/storage-headroom`.
- Share plan-scoped liveness and process facts; narrowly exempt allowlisted sshd EACCES probes.
- Add opt-in --fetch and isolated RECLAIM_CONFIG declarations; validate the complete tmp-HOME CLI and v2 receipts.
