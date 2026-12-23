import { plan, loadConfig } from "#src/engine.ts";
import type { Target } from "#src/targets/index.ts";

async function run(): Promise<number> {
  const { config } = loadConfig();
  if (config === null) return 2;
  const target: Target = {
    name: "fake-scanner",
    tier: "blind",
    available: () => ({ available: true, skip_reason: null }),
    plan: async () => {
      process.stdout.write("scanning\n");
      await new Promise(() => {});
      return [];
    },
    // plan() never resolves, so act() is never reached.
    act: () => ({
      ok: false,
      bytes_freed: null,
      error: "fake-scanner never reaches act",
    }),
  };
  await plan([target], { context: { config, mode: "plan", log: () => {} } });
  return 0;
}

process.exitCode = await run();
