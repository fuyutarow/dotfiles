import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCoreFloor } from "#src/core-floor.ts";

test("a timed-out installation observation is not reported as absence", async () => {
  const result = await checkCoreFloor(
    {
      read: (tool) => Promise.resolve(`${tool} 9.0.0`),
      installed: (tool) =>
        Promise.resolve(tool === "agx" ? { stderr: "", timeout: true } : true),
      upgrade: () => Promise.resolve(),
    },
    false,
  );
  expect(result.detail).toBe("agx: probe timed out; retry the check");
});

test.each([
  [
    "a program in the Cellar is the declared package, without a brew command",
    true,
    0,
  ],
  ["another program of that name is not", false, 1],
] as const)(
  "%s",
  async (label, packaged, exit) => {
    expect(label).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), "core-floor-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const tool of ["agx", "semlint"]) {
      const home = packaged ? join(dir, "Cellar", tool, "9.0.0/bin") : dir;
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, tool), `#!/bin/sh\necho '${tool} 9.0.0'\n`);
      chmodSync(join(home, tool), 0o755);
      symlinkSync(join(home, tool), join(bin, tool));
    }
    const child = Bun.spawn(
      [process.execPath, join(REPO_ROOT, "tools/tool-tiers/src/core-floor.ts")],
      {
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(9000),
        killSignal: "SIGKILL",
      },
    );
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(exit);
  },
  10_000,
);
