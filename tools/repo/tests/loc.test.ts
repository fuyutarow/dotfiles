import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { isSource, rowOf } from "#root/loc.ts";

test("the folders of a path decide its row", () => {
  const rows = {
    "agents/hooks/run.sh": "agents/hooks",
    "agents/hooks/tests/a.ts": "test agents/hooks",
    "agents/skills/x/scripts/a.test.ts": "test agents/skills",
    "agents/codex/hooks/run.sh": "agents",
    "config/zsh/zshrc": "config",
    "standard-presets/python/tests/test_a.py": "test standard-presets",
    "tools/smart-open/src/a.ts": "tools/*",
    "tools/repo/loc.ts": "tools/repo",
    "tools/repo/tests/loc.test.ts": "test tools/repo",
    "newfolder/a.ts": "newfolder",
    "a.ts": "(root)",
  };
  for (const [path, row] of Object.entries(rows)) expect(rowOf(path)).toBe(row);
});

test("programs of our own are counted, others are not", () => {
  for (const path of ["a/b.ts", "a/b.zsh", "config/zsh/zprofile.wsl"])
    expect(isSource(path, false)).toBe(true);
  expect(isSource("config/wsl/bin/wsl-clipboard", true)).toBe(true);
  for (const path of [
    "README.md",
    "mise.toml",
    "archives/a.ts",
    "agents/hooks/vendor/deps.js",
    ".githooks/pre-push",
    "a/.hidden/b.ts",
  ])
    expect(isSource(path, false)).toBe(false);
});

test("a failing counter ends nonzero and names the repair", async () => {
  const bin = await mkdtemp(join(tmpdir(), "loc-"));
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(bin, { recursive: true });
  });
  await standIn(join(bin, "scc"), "#!/bin/sh\nexit 3\n");
  const run = Bun.spawnSync(
    [process.execPath, join(REPO_ROOT, "tools/repo/loc.ts")],
    {
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
      },
    },
  );
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("Run: mise install");
  expect(run.stdout.toString()).toBe("");
});
