import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

test("retired task in a skill fails, while documented consumer tasks are exempt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-tasks-"));
  const mise = join(directory, "mise");
  await standIn(
    mise,
    '#!/bin/sh\nprintf \'[{"name":"unrelated","aliases":[]}]\'\n',
  );
  const child = Bun.spawn(
    [process.execPath, "tools/repo/lint-skills-tasks.ts"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: `${directory}:${process.env["PATH"]}` },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code).toBe(1);
  expect(err).toMatch(
    /operating-wsl2-on-windows\/SKILL\.md:\d+: unknown mise task wsl:wake/u,
  );
  expect(err).not.toContain("unknown mise task latex:lint");
  expect(out).not.toContain("PASS");
});
