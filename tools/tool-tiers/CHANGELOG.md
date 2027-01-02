# Changelog

## 0.6.0 — 2027-01-02

- a package can be declared { state = "absent" }: it is no longer a declared one, and the install step uninstalls such a formula

## 0.5.0 — 2027-01-01

- tool audit reports every command that two files of the machine layer provide, not only earlier copies of Homebrew commands

## 0.4.0 — 2026-12-29

- A command that we replaced answers any program that starts it with what to use, not only a person at a shell

## 0.3.0 — 2026-12-26

- Packages are declared in mise.toml and mise.ondemand.toml and installed by mise; Homebrew is no longer needed.

## 0.2.10 — 2026-12-24

- A version check that fails names its cause.

## 0.2.9 — 2026-12-11

- df routes to duf

## 0.2.8 — 2026-11-25

- The WSL tier condition uses isWslDistro, so a container on the WSL kernel gets no WSL-only entries

## 0.2.7 — 2026-11-01

- Map the neovim formula to its nvim command.

## 0.2.6 — 2026-10-31

- Allow slower Homebrew core-floor probes and report timeouts accurately

## 0.2.5 — 2026-10-31

- Read tool command mappings asynchronously.

## 0.2.4 — 2026-10-30

- Raise the semlint core floor to 0.2.1.

## 0.2.3 — 2026-10-30

- Fix brew shadow doctor test fixtures and PATH expectations

## 0.2.2 — 2026-10-30

- Replace dx with semlint as a core Homebrew tool.

## 0.2.1 — 2026-10-29

- Warn on dx name collisions while retaining core floor failures.

## 0.2.0 — 2026-10-29

- Check declared agx and dx version floors and diagnose untrusted taps.

## 0.1.4 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.1.3 — 2026-10-16

- Detect duplicate PATH copies of declared Homebrew commands
- Detect Homebrew command shadows before brew on PATH or in user bin directories, ignoring later system copies.

## 0.1.2 — 2026-10-15

- Map the macOS espanso cask to its espanso command for tier lookup and audits.

## 0.1.1 — 2026-10-14

- Map the WSL Codex cask to its `codex` command, include casks in tier lookup, and install missing declared casks with `brew install --cask`.
