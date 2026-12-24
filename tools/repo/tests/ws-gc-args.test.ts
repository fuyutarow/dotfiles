// The nightly collection deletes: an argument, --help too, must not start it.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

test.each([
  ["--help", 0],
  ["--dry", 1],
  ["soks", 2],
])("%s collects nothing and ends with %i", async (argument, ends) => {
  const home = await mkdtemp(join(tmpdir(), "ws-gc-args-"));
  await mkdir(join(home, "dotfiles"));
  const child = Bun.spawn(
    [process.execPath, join(REPO_ROOT, "tools/repo/ws-gc-log.ts"), argument],
    {
      env: { HOME: home, PATH: "/nonexistent" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const code = await child.exited;
  expect(code).toBe(ends);
  // Not even its log folder.
  expect(await readdir(home)).not.toContain(".local");
});
