// `check -- <revision>` works in a new checkout, which holds no installed packages: the shared check:parts runs setup first.
import { $ } from "bun";
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { refusalsBeforeTasks } from "#root/publishing/publish.ts";

const scratch = await mkdtemp(join(tmpdir(), "shared-check-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

test("check of a revision installs before it checks", async () => {
  const repo = join(scratch, "repo");
  const env = {
    ...process.env,
    MISE_TRUSTED_CONFIG_PATHS: scratch,
    XDG_STATE_HOME: join(scratch, "state"),
  };
  await $`mkdir -p ${repo}`.quiet();
  await $`${process.execPath} ${join(REPO_ROOT, "standard-presets/src/cli.ts")} apply publishing --to ${repo}`
    .env(env)
    .quiet();
  await Bun.write(
    join(repo, "mise.toml"),
    `[task_config]
includes = [".publishing/tasks.toml"]

[tasks]
setup = "touch installed"
"fmt:check" = "test -f installed"
"lint:own" = "test -f installed"
test = "test -f installed"
# replaces lint:start -- this fixture has no README
"lint:start" = "true"
`,
  );
  await Bun.write(join(repo, ".gitignore"), "installed\n");
  await $`jj git init --colocate`.cwd(repo).env(env).quiet();
  await $`jj commit -m one`.cwd(repo).env(env).quiet();
  const checked = await $`mise run check -- @-`
    .cwd(repo)
    .env(env)
    .nothrow()
    .quiet();
  expect(checked.exitCode, checked.stderr.toString()).toBe(0);
}, 60_000);

test("dotfiles itself runs the shared gates, and says why where it does not", async () => {
  // Above a checkout below the home folder lie the personal settings, and what trusts them is not in the state folder of a test.
  process.env["MISE_CEILING_PATHS"] = dirname(REPO_ROOT);
  expect(await refusalsBeforeTasks(REPO_ROOT)).toStrictEqual([]);
}, 60_000);
