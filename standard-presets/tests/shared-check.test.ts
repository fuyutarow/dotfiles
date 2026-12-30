// `check -- <revision>` works in a new checkout, which holds no installed packages: the shared check:parts runs setup first.
import { afterAll, expect, test } from "bun:test";
import { dirname } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { refusalsBeforeTasks } from "#root/publishing/publish.ts";
import { consumers } from "#tests/consumers.ts";

const { folder, settings, must, run, remove } = await consumers("shared-check");
afterAll(remove);

test("check of a revision installs before it checks", async () => {
  const repo = await folder({
    "mise.toml": settings(`setup = "touch installed"
"fmt:check" = "test -f installed"
"lint:own" = "test -f installed"
test = "test -f installed"
`),
    ".gitignore": "installed\n",
  });
  await must(repo, "jj", "git", "init", "--colocate");
  await must(repo, "jj", "commit", "-m", "one");
  const { code, text } = await run(repo, "mise", "run", "check", "--", "@-");
  expect(code, text).toBe(0);
}, 60_000);

test("dotfiles itself runs the shared gates with the values it gives to every repository, and says why where it does not", async () => {
  // Above a checkout below the home folder lie the personal settings, and what trusts them is not in the state folder of a test.
  process.env["MISE_CEILING_PATHS"] = dirname(REPO_ROOT);
  expect(await refusalsBeforeTasks(REPO_ROOT)).toStrictEqual([]);
}, 60_000);
