// `mise run pull` with the machine's own mise and jj configuration, in throwaway repositories: a person types it in any of them.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

setDefaultTimeout(60_000);
const scratch = await mkdtemp(join(tmpdir(), "machine-tasks-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const env = {
  ...process.env,
  MISE_GLOBAL_CONFIG_FILE: join(REPO_ROOT, "config/mise/dotfiles.toml"),
  MISE_TRUSTED_CONFIG_PATHS: `${scratch}:${REPO_ROOT}`,
  JJ_CONFIG: join(REPO_ROOT, "config/jj/config.toml"),
  JJ_USER: "Fixture",
  JJ_EMAIL: "fixture@example.test",
};
const jj = (cwd: string, ...args: string[]): Promise<string> =>
  $`jj --no-pager ${args}`.cwd(cwd).env(env).quiet().text();

/** A clone with one commit of its own, whose origin has moved on since. */
async function behind(name: string): Promise<string> {
  const home = join(scratch, name);
  const remote = join(home, "remote");
  const theirs = join(home, "theirs");
  const mine = join(home, "mine");
  await mkdir(home);
  await jj(home, "git", "init", "--no-colocate", remote);
  const url = join(remote, ".jj/repo/store/git");
  await jj(home, "git", "init", "--no-colocate", theirs);
  const publish = async (file: string): Promise<void> => {
    await Bun.write(join(theirs, file), file);
    await jj(theirs, "commit", "-m", file);
    await jj(
      theirs,
      "bookmark",
      "set",
      "alpha",
      "-r",
      "@-",
      "--allow-backwards",
    );
    await jj(
      theirs,
      "git",
      "push",
      "--remote",
      "origin",
      "--bookmark",
      "alpha",
    );
  };
  await jj(theirs, "git", "remote", "add", "origin", url);
  await publish("base");
  await jj(home, "git", "clone", "--no-colocate", url, mine);
  await jj(mine, "new", "alpha@origin");
  await Bun.write(join(mine, "sub/own"), "own");
  await jj(mine, "commit", "-m", "own");
  await publish("newer");
  return mine;
}
const pull = (cwd: string) =>
  $`mise run pull`.cwd(cwd).env(env).nothrow().quiet();

test.concurrent("pull works in a repository that declares no task, also below its root", async () => {
  const mine = await behind("without-tasks");
  await Bun.write(join(mine, "draft"), "not committed");
  const pulled = await pull(join(mine, "sub"));
  expect({
    code: pulled.exitCode,
    err: pulled.exitCode === 0 ? "" : pulled.stderr.toString(),
  }).toStrictEqual({ code: 0, err: "" });
  expect(
    (
      await jj(
        mine,
        "log",
        "--no-graph",
        "-r",
        "::@- ~ root()",
        "-T",
        'description.first_line() ++ " "',
      )
    ).trim(),
  ).toBe("own newer base");
  expect(await Bun.file(join(mine, "draft")).text()).toBe("not committed");
});

test.concurrent("a repository's own pull runs instead", async () => {
  const mine = join(scratch, "own-task");
  await mkdir(mine);
  await Bun.write(
    join(mine, "mise.toml"),
    '[tasks.pull]\nrun = "echo its own"\n',
  );
  const pulled = await pull(mine);
  expect(pulled.stdout.toString()).toContain("its own");
  expect(pulled.exitCode).toBe(0);
});

test.concurrent("pull outside a repository says so and fails", async () => {
  const nowhere = join(scratch, "nowhere");
  await mkdir(nowhere);
  const pulled = await pull(nowhere);
  expect(pulled.exitCode).not.toBe(0);
  expect(pulled.stderr.toString()).toContain("no jj repo");
});
