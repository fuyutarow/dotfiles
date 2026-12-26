// `mise run up` (m up) — update everything through topgrade (config/topgrade/topgrade.toml decides which
// steps exist). Consumer: a human at a terminal; topgrade's own output is the report.
//
// Never a silent success: until 2026-10-05 a missing topgrade printed "completed with some errors"
// and exited 0. Exit: topgrade's own status; 1 when topgrade is missing or the packages were not updated.
import { $ } from "bun";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

const say = (line: string): void => {
  process.stderr.write(`up: ${line}\n`);
};

async function main(): Promise<number> {
  if (Bun.which("topgrade") === null) {
    say("topgrade is not installed (mise.toml: mise run install:tools)");
    return 1;
  }

  // topgrade updates the packages through brew. A machine that mise set up has none.
  let packages = 0;
  if (Bun.which("brew") === null) {
    packages = (
      await $`mise -C ${REPO_ROOT} bootstrap packages upgrade --yes`.nothrow()
    ).exitCode;
    if (packages !== 0) say("the packages were not all updated");
  }

  const r = await $`topgrade --disable containers`.nothrow();
  if (r.exitCode !== 0)
    say("topgrade finished with failed steps (listed above)");
  return r.exitCode === 0 ? packages : r.exitCode;
}

process.exitCode = await main();
