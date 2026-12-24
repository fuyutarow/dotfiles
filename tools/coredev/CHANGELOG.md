# Changelog

## 0.5.3 — 2026-12-24

- A failure of the command itself exits 2, not 1, and is marked FATAL.

## 0.5.2 — 2026-11-25

- Error handling uses better-result instead of neverthrow
- The local host kind comes from isWslDistro, so a container on the WSL kernel deploys as linux

## 0.5.1 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.5.0

- Converge declared Codex settings as a target-host profile step.

## 0.4.0

- Add sccache and soks-govern profile steps.

## 0.3.0

- Replace the legacy auth transfer with configured CLI and fnox credential pushes.
- Add the Linux C toolchain step before core tools.

## 0.2.0

- Add login-shell and stale herdr server profile steps.

## 0.1.1

- Advance the planner package release after rebasing on the characterization baseline.

## 0.1.0

- Add profile-based deployment planning and dry-run CLI.
- Declare unimplemented WSL commands.
