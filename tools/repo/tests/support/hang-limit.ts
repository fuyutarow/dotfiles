// The one limit that only ends a hang. No test asserts speed with it, so it is far above what any
// test takes on a loaded machine. It is the second preload of bunfig.toml: the later
// setDefaultTimeout wins over the one of test-tmp.ts and over `--timeout` on the command line.
import { setDefaultTimeout } from "bun:test";

export const HANG_LIMIT_MS = 120_000;

setDefaultTimeout(HANG_LIMIT_MS);
