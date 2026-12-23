import { $ } from "bun";
import { consola } from "consola";

// Terminal-state hygiene regression tests (real pty via zsh/zpty; the timeout IS an
// assertion — one guarded regression is a hang).
const to = Bun.which("timeout") ?? Bun.which("gtimeout");

if (to === null) {
  consola.error(
    "[FAIL] timeout(1) is required to bound the terminal-hygiene regression suite",
  );
  process.exitCode = 1;
} else {
  const res =
    await $`${to} 120 zsh config/zsh/tests/terminal-hygiene.test.zsh`.nothrow();
  process.exitCode = res.exitCode;
}
