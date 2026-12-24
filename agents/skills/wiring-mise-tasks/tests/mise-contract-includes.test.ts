// An included task file that is not there: mise lists the other tasks and says nothing.
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTRACT = fileURLToPath(
  import.meta.resolve("#scripts/mise-contract.ts"),
);
const root = await mkdtemp(join(tmpdir(), "mise-contract-includes-"));
afterAll(() => rm(root, { recursive: true, force: true }));

test("an included file that is not there is refused by name, one that is there is not", async () => {
  await Bun.write(
    join(root, "mise.toml"),
    '[task_config]\nincludes = ["shared/tasks.toml", "gone/tasks.toml", "more"]\n[tasks]\nlint = "true"\n',
  );
  await Bun.write(join(root, "shared/tasks.toml"), '[pull]\nrun = "true"\n');
  await Bun.write(join(root, "more/x.toml"), '[test]\nrun = "true"\n');
  const child = Bun.spawn([process.execPath, CONTRACT, root], {
    env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([child.stdout.text(), child.exited]);
  expect(code).toBe(1);
  expect(out.match(/^FAIL {2}includes: .*$/gmu)).toStrictEqual([
    expect.stringContaining("gone/tasks.toml is not there"),
  ]);
});
