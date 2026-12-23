// Fixture binary: real CLI parsing/registry/engine with an injected process filesystem.
import { main } from "#src/reclaim.ts";
import { createLivenessSnapshot } from "#src/liveness/facts.ts";
import { registry } from "#src/targets/index.ts";
import { Result } from "@dotfiles/shared/src/result.ts";

async function run(): Promise<number> {
  const procRoot = process.env["RECLAIM_UNIT_PROC_ROOT"];
  if (procRoot === undefined) {
    process.stderr.write("fixture requires RECLAIM_UNIT_PROC_ROOT\n");
    return 2;
  }
  const result = await Result.tryPromise({
    try: () =>
      main(undefined, registry, {
        captureLiveness: (config) =>
          createLivenessSnapshot(config, { procs: { procRoot } }),
      }),
    catch: (e: unknown) => e,
  });
  if (result.isErr())
    process.stderr.write(`fixture: ${String(result.error)}\n`);
  return result.isOk() ? result.value : 2;
}

process.exitCode = await run();
