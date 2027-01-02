// The limit that only ends a hang: no test asserts speed with it. test-tmp.ts, the preload of bunfig.toml, sets it.
// Bun 1.5.0 gives a preload's setDefaultTimeout to every file with `bun test --parallel` (also =1), else to the first
// file only, and ignores `[test] timeout` of bunfig.toml: run several files with `mise run test:ts -- <paths>`.
export const HANG_LIMIT_MS = 120_000;
