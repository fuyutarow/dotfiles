// The limit that only ends a hang: no test asserts speed with it. test-tmp.ts, the preload of bunfig.toml, sets it,
// but Bun 1.5.0 applies a preload's setDefaultTimeout to the first test file of a process only; the later files
// have Bun's 5 s unless they or the command line (`bun test --timeout`) say otherwise.
export const HANG_LIMIT_MS = 120_000;
