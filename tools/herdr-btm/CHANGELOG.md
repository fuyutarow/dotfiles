# Changelog

## 0.2.14 — 2026-12-24

- The page gives the timer's real interval, 60 seconds.

## 0.2.13 — 2026-12-24

- A herdr command that hangs ends at its time limit and says so.

## 0.2.12 — 2026-12-24

- A closed btm tab is recreated within 60 s instead of 5 s

## 0.2.11 — 2026-12-23

- Failures are TaggedError classes named for each refused step of ensure; the text printed by btmp ensure is unchanged

## 0.2.10 — 2026-12-11

- Status marks come from figures (✘ error, ⚠ warning without VS16), the same source as coralbase's CLIs

## 0.2.9 — 2026-11-25

- Error handling uses better-result instead of neverthrow

## 0.2.8 — 2026-11-12

- Keep one btm tab after a Herdr server restart: count restored btm tabs before creating, and close only duplicate btm-only tabs.

## 0.2.7 — 2026-11-08

- Restore the agent report while btm remains running.

## 0.2.6 — 2026-10-30

- Keep automatic btm presence to one per Herdr server while respecting close.

## 0.2.5 — 2026-10-30

- Respect closing the automatically created btm tab in each Herdr workspace.

## 0.2.4 — 2026-10-24

- Narrow the single BTM row before returning it in integration coverage

## 0.2.3 — 2026-10-19

- Add sampler-backed GPU details to the btm Herdr label

## 0.2.2 — 2026-10-17

- Repair existing btm tab labels through herdr tab rename without replacing panes.

## 0.2.1 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.2.0 — 2026-10-16

- Keep one btmp pane per herdr server with a documented scheduler and preserve plain btm arguments outside herdr.

## 0.1.1 — 2026-10-16

- Show btmp CPU, RAM and tmpfs summary through supported default sidebar metadata rows.
