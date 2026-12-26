// The copy brings agent skills, and a machine that may not fetch them still passes. What lint:lock refuses is in refused-mistakes.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { ending } from "@dotfiles/shared/src/program.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = await mkdtemp(join(tmpdir(), "shared-lock-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const env = {
  ...process.env,
  MISE_CONFIG_DIR: join(scratch, "settings"),
  MISE_DATA_DIR: join(scratch, "data"),
  MISE_CACHE_DIR: join(scratch, "cache"),
  MISE_STATE_DIR: join(scratch, "state"),
  MISE_CEILING_PATHS: scratch,
  MISE_TRUSTED_CONFIG_PATHS: scratch,
  // As on the machines of a CI: the skills are not there and nobody may fetch them.
  MISE_SKILLS_FETCH: "false",
};

/** A repository that took the preset. */
async function repository(): Promise<string> {
  const repo = await mkdtemp(join(scratch, "repo-"));
  await Bun.write(
    join(repo, "mise.toml"),
    '[task_config]\nincludes = [".oxlint/tasks.toml"]\n',
  );
  const applied = await ending(
    [
      process.execPath,
      join(REPO_ROOT, "standard-presets/src/cli.ts"),
      "apply",
      "typescript",
      "--to",
      repo,
    ],
    { cwd: repo, env, timeoutMs: 30_000 },
  );
  expect(applied.code, applied.stderr).toBe(0);
  return repo;
}

async function mise(repo: string, ...words: string[]) {
  const { code, stdout, stderr } = await ending(["mise", ...words], {
    cwd: repo,
    env,
    timeoutMs: 30_000,
  });
  return { code, text: stdout + stderr };
}

test("a repository that only took the copy passes, and installs without the network", async () => {
  const repo = await repository();
  for (const words of [
    ["run", "lint:lock"],
    ["run", "lint:level"],
    ["install"],
  ]) {
    const result = await mise(repo, ...words);
    expect(result.code, result.text).toBe(0);
  }
}, 60_000);
