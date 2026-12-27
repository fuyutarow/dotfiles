import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { copyPublished, startOf } from "@dotfiles/fresh-machine/build.ts";
import { startRefusal } from "@dotfiles/standard-presets/publishing/publish.ts";

test("the block that the shared lint asks for is the one that the empty machine runs", () => {
  const block = startRefusal("", "origin https://github.com/example/one.git")
    .split("\n")
    .slice(1)
    .join("\n");
  expect(startOf(`# One\n\n\`\`\`bash\n${block}\n\`\`\`\n`)).toStrictEqual({
    block,
    url: "https://github.com/example/one.git",
    name: "one",
  });
  expect(
    startOf("# One\n\n```sh\ncargo install one\n```\n".replaceAll("\\", "")),
  ).toBeUndefined();
});

test("what a new machine would get is tried, not what lies in the checkout", async () => {
  const home = await mkdtemp(join(tmpdir(), "fresh-machine-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(home, { recursive: true, force: true }),
  };
  const repo = join(home, "repo");
  const jj = (...words: string[]) =>
    $`jj ${words}`
      .cwd(repo)
      .env({
        ...process.env,
        JJ_USER: "Fixture",
        JJ_EMAIL: "fixture@example.test",
      })
      .quiet();
  await $`jj git init --colocate ${repo}`.quiet();
  await Bun.write(join(repo, "a.txt"), "published\n");
  await jj("commit", "-m", "one");
  await $`git init --quiet --bare ${join(home, "origin.git")}`.quiet();
  await jj("bookmark", "create", "alpha", "-r", "@-");
  await jj("git", "remote", "add", "origin", join(home, "origin.git"));
  await jj("git", "push", "--remote", "origin", "--bookmark", "alpha");
  await Bun.write(join(repo, "a.txt"), "unfinished\n");
  await Bun.write(join(repo, "b.txt"), "unfinished\n");
  const copied = await copyPublished(repo, join(home, "seed"));
  expect(copied.isOk() && copied.value).toBe(1);
  expect(await Bun.file(join(home, "seed/a.txt")).text()).toBe("published\n");
  expect(await Bun.file(join(repo, "a.txt")).text()).toBe("unfinished\n");
}, 60_000);
