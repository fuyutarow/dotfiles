// A commit of jj-commit.ts goes out through the shared push, from a checkout in which several sessions write.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleEntry } from "@dotfiles/shared/src/bundle-entry.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

setDefaultTimeout(120_000);
const scratch = await mkdtemp(join(tmpdir(), "jj-commit-writer-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const source = fileURLToPath(import.meta.resolve("#scripts/jj-commit.ts"));
const publisher = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
// As skills:sync deploys it: one file, with the publisher's code inside.
const built = await bundleEntry(source);
if (!built.ok) expect.unreachable(built.error);
const deployed = join(scratch, "deployed/jj-commit.ts");
await Bun.write(deployed, built.text);

async function shared(program: string) {
  const home = await mkdtemp(join(scratch, "case-"));
  const [seed, origin, at] = [
    join(home, "seed"),
    join(home, "origin.git"),
    join(home, "checkout"),
  ];
  const as = (session: string) => ({
    ...process.env,
    JJ_USER: "Fixture",
    JJ_EMAIL: "fixture@example.test",
    CLAUDE_CODE_SESSION_ID: session,
    MISE_TRUSTED_CONFIG_PATHS: home,
  });
  const jj = (cwd: string, ...args: string[]) =>
    $`jj ${args}`.cwd(cwd).env(as("setup")).quiet().text();
  await jj(home, "git", "init", "--colocate", seed);
  await Bun.write(
    join(seed, "mise.toml"),
    `[tasks]\n"hook:pre-commit" = "! grep -q refused a.txt"\n"push:check" = "true"\n`,
  );
  await Bun.write(join(seed, "a.txt"), "a\n");
  await jj(seed, "commit", "-m", "base");
  await jj(seed, "bookmark", "create", "alpha", "-r", "@-");
  await $`git init --quiet --bare ${origin}`.quiet();
  await jj(seed, "git", "remote", "add", "origin", origin);
  await jj(seed, "git", "push", "--remote", "origin", "--bookmark", "alpha");
  await jj(home, "git", "clone", "--colocate", origin, at);
  await $`jj bookmark track alpha@origin`.cwd(at).nothrow().quiet();
  await jj(at, "new", "alpha@origin");
  const run = async (session: string, ...argv: string[]) => {
    const child = await $`${process.execPath} ${argv}`
      .cwd(at)
      .env(as(session))
      .nothrow()
      .quiet();
    return {
      exit: child.exitCode,
      text: child.stdout.toString() + child.stderr.toString(),
    };
  };
  return {
    write: (name: string, text: string) => Bun.write(join(at, name), text),
    commit: (session: string, message: string, name: string) =>
      run(session, program, "-m", message, "--", name),
    push: (session: string) => run(session, publisher, "push"),
    log: (revset: string) =>
      jj(at, "log", "--no-graph", "-r", revset, "-T", "description"),
    published: async () =>
      (await $`git --git-dir ${origin} log --format=%s alpha`.quiet().text())
        .trim()
        .split("\n"),
  };
}

test.each([
  ["source", source],
  ["deployed copy", deployed],
])(
  "%s: a session publishes what it committed, and nobody else's",
  async (_form, program) => {
    const repo = await shared(program);
    await repo.write("a.txt", "mine\n");
    const recorded = await repo.commit("one", "mine", "a.txt");
    expect(recorded.exit, recorded.text).toBe(0);
    expect(await repo.log("@-")).toBe("mine\n\nWritten-In: claude:one\n");
    const pushed = await repo.push("one");
    expect(pushed.exit, pushed.text).toBe(0);
    expect(await repo.published()).toStrictEqual(["mine", "base"]);
    // Another session's commit below one's own.
    await repo.write("b.txt", "theirs\n");
    await repo.commit("two", "theirs", "b.txt");
    await repo.write("a.txt", "mine again\n");
    await repo.commit("one", "mine again", "a.txt");
    const refused = await repo.push("one");
    expect(refused.exit).not.toBe(0);
    expect(refused.text).toContain("theirs (claude:two)");
    expect(await repo.published()).toStrictEqual(["mine", "base"]);
  },
);

test("a gate that refuses leaves the commits and their messages as they were", async () => {
  const repo = await shared(source);
  const before = await repo.log("::@");
  await repo.write("a.txt", "refused\n");
  const refused = await repo.commit("one", "mine", "a.txt");
  expect(refused.exit).toBe(1);
  expect(await repo.log("::@")).toBe(before);
});
