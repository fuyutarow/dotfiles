# Changelog

## 0.3.0 — 2026-12-30

- While less than ten percent of the memory is available, every session is told which programs hold it and who started them, and no launcher is started

## 0.2.17 — 2026-12-25

- Below the deny line agx ws store is let through in place of agx ws gc.

## 0.2.16 — 2026-12-24

- The allowlist for a full drive names mise run gc and m gc in place of the retired reclaim tasks.

## 0.2.15 — 2026-12-24

- The verdict no longer cuts its output on a pipe.

## 0.2.14 — 2026-12-24

- A drive that cannot be measured is reported instead of being skipped silently.

## 0.2.13 — 2026-12-11

- duf is an allowed read-only command below the deny line, like df
- The storage gate judges with the last config that passed validation: a valid storage-headroom.toml is stored atomically as a last-known-good snapshot beside the statfs cache, an invalid edit then allows calls with a warning naming the config path, the errors and the snapshot time, and with no usable snapshot (absent or corrupt) the gate still denies, naming the file and the fix.
- The /tmp inode warn and deny lines are read from [tmp] in storage-headroom.toml instead of a hard-coded copy

## 0.2.12 — 2026-11-25

- Error handling uses better-result instead of neverthrow
- WSL is decided by isWslDistro, so a container on the WSL kernel is treated as plain Linux

## 0.2.11 — 2026-11-08

- Allow explicit workspace GC apply under the deny line.

## 0.2.10 — 2026-11-08

- Remove advisory state subtree budget reporting

## 0.2.9 — 2026-11-08

- Report state subtree budgets as advisory storage warnings

## 0.2.8 — 2026-11-08

- Allow safe agx workspace cleanup under storage pressure.

## 0.2.7 — 2026-10-31

- Accept zero-byte directory measurements.

## 0.2.6 — 2026-10-31

- Use asynchronous filesystem and process operations for storage decisions.

## 0.2.5 — 2026-10-23

- Generalize consumer identifiers in fixtures and source comments

## 0.2.4 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.2.3 — 2026-10-16

- Leave workspace creation enforcement to ws-sole-creator and remove duplicate checkout policy gates

## 0.2.2 — 2026-10-16

- Export inode warning and denial thresholds for statusline without changing enforcement values.

## 0.2.1 — 2026-10-15

- Allow unparseable jj workspace adds with a warning and name the sparse command for proven policy denials

## 0.2.0

- Expose the storage allow/warn/deny decision as a tools entry; the PreToolUse hook only adapts stdin and the vendor envelope.
- Move command, checkout, cache, budget, and recovery policy tests alongside the decision logic; reuse shared config validators.

## 0.1.3

- Allow small hook writes to the current user's session scratchpad below the storage deny line.

## 0.1.2

- Replace the detached checkout-size measurement with bounded synchronous probes and a shared per-repository cache entry.

## 0.1.1

- Keep unknown checkout sizes from blocking small `jj` repositories while a bounded background measurement fills the cache.

## 0.1.0

- Add the read-only `storage-headroom` CLI over the shared storage policy.
