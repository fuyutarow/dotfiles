import { entry } from "@dotfiles/shared/src/entry.ts";
// Fixture binary: real CLI parsing/registry/engine with an injected process filesystem.
import { main } from "#src/reclaim.ts";
import { createLivenessSnapshot } from "#src/liveness/facts.ts";
import { registry } from "#src/targets/index.ts";

async function run(): Promise<number> {
  const procRoot = process.env["RECLAIM_UNIT_PROC_ROOT"];
  if (procRoot === undefined) {
    process.stderr.write("fixture requires RECLAIM_UNIT_PROC_ROOT\n");
    return 2;
  }
  return main(undefined, registry, {
    captureLiveness: (config) =>
      createLivenessSnapshot(config, { procs: { procRoot } }),
  });
}

await entry(run);
