// Terminal-state hygiene regression tests (real pty via zsh/zpty). One guarded regression is a hang, so the suite is bounded; the
// bound is far above its two minutes on a busy machine, because a cut-off suite says nothing about the terminal.
import { ending } from "@dotfiles/shared/src/program.ts";

const SUITE_MS_MAX = 10 * 60_000;

const suite = await ending(
  ["zsh", "config/zsh/tests/terminal-hygiene.test.zsh"],
  { timeoutMs: SUITE_MS_MAX },
);
process.stdout.write(suite.stdout);
process.stderr.write(suite.stderr);
// The last case printed is the one before the case that hung.
if (suite.timedOut)
  process.stderr.write(
    "[FAIL] terminal-hygiene: a case after the last one printed did not end\n",
  );
process.exitCode = suite.code;
