# Changelog

## 0.6.0 — 2026-12-29

- Commands that began or ended between the two readings count for the session that ran them; most of the work was done by those and belonged to nobody

## 0.5.3 — 2026-12-28

- A reading is divided by the time that passed between its two samples: on a machine short of memory every session read many times too high

## 0.5.2 — 2026-12-24

- agent-cpu.json says why agx was not read (agx_why).

## 0.5.1 — 2026-12-24

- A measuring program that hangs ends at its time limit.

## 0.5.0 — 2026-12-23

- agent-cpu recognises daemon-started Claude sessions (versioned binary, --session-id) and publishes running_runs with each run's dispatcher session

## 0.4.1 — 2026-12-11

- Background Claude sessions (argv[0] 'claude bg-spare') are counted as agents, so their workers reach herdr's wkr

## 0.4.0 — 2026-11-25

- agent-cpu answers -V/--version and --help and rejects unknown flags through the shared CLI surface; --out is unchanged
- Each session's workers carry their runs' ids and start times (workers.runs)

## 0.3.1 — 2026-10-31

- Resolve Codex resume sessions without an open rollout descriptor.

## 0.3.0 — 2026-10-30

- Add macOS process resource sampling

## 0.2.0 — 2026-10-30

- Add schema 2 RAM and VRAM resource metrics
