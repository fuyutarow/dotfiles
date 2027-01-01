# Changelog

## 1.2.11 — 2027-01-01

- The rate limit is a function of the time it is given, so its rules are tested without waiting on the machine.

## 1.2.10 — 2026-12-24

- A helper that hangs is stopped at its time limit together with its children.

## 1.2.9 — 2026-12-24

- A directory that cannot be read is reported with the cause.

## 1.2.8 — 2026-12-11

- A leftover socket from a dropped ssh session is reported as information, not an error; other fallbacks are warnings

## 1.2.7 — 2026-11-27

- Paths follow the repository's move of topic directories under config/ (for example config/cocoindex, config/zsh).

## 1.2.6 — 2026-11-25

- Error handling uses better-result instead of neverthrow
- WSL is decided by isWslDistro, so a container on the WSL kernel is treated as plain Linux

## 1.2.5 — 2026-11-20

- Take the desktop-session interop runner from tools/shared

## 1.2.4 — 2026-11-18

- On WSL the explorer.exe opener starts through the interactive desktop session's interop socket (scripts/wsl-interop-session.ts), not the pane's inherited WSL_INTEROP; with no qualifying socket it keeps the inherited one and says so on stderr

## 1.2.3 — 2026-11-10

- A loopback ssh session (the terminal on this same machine) opens locally when no forward answers

## 1.2.2 — 2026-10-31

- Use async socket discovery.

## 1.2.1 — 2026-10-31

- Route human-facing smart-open messages through consola.

## 1.2.0 — 2026-10-19

- Add vouched Obsidian shadow removal with --app obsidian --forget.

## 1.1.1 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 1.1.0 — 2026-10-17

- Open remote directories in Mac Obsidian through vouched SSH shadow vaults.

## 1.0.2 — 2026-10-16

- Narrow socket file keys explicitly in regression tests

## 1.0.1 — 2026-10-15

- Replace synchronous filesystem and subprocess operations with awaited async APIs.

## 1.0.0 — 2026-10-07

- Moved from `smart-open/` to `tools/smart-open/` (`src/`, `tests/`); behavior unchanged.
- `smart-open --version` prints the version of this package.json.
