// What is declared and not locked does not leave, and push and check say so before any task runs.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { append, consumers, edit } from "#tests/consumers.ts";

setDefaultTimeout(120_000);
const { scratch, env, folder, settings, run, must, remove } =
  await consumers("shared-lock");
afterAll(remove);

/** A jj repository whose setup installs, as the shared one does, and writes the lock where it may. */
async function published(own: string, tool = ""): Promise<string> {
  const repo = await folder({
    "mise.toml": settings(
      'setup = "touch installed"\n"fmt:check" = "true"\ntest = "true"\n',
      own,
    ).replace("[tools]\n", `[tools]\n${tool}`),
    ".gitignore": "installed\n",
  });
  await must(repo, "jj", "git", "init", "--colocate");
  await must(repo, "jj", "commit", "-m", "one");
  return repo;
}

/** An empty remote; returns the address of its Git store. */
async function remote(): Promise<string> {
  const origin = await mkdtemp(join(scratch, "origin-"));
  await must(origin, "jj", "git", "init", "--no-colocate");
  return join(origin, ".jj/repo/store/git");
}
const PUBLISH = "jj git push --remote origin --bookmark alpha".split(" ");

test("an install leaves the lock as it is, and lint:lock passes it", async () => {
  const repo = await published("");
  const lock = Bun.file(join(repo, "mise.lock"));
  const before = await lock.text();
  for (const words of [["install"], ["install"], ["run", "lint:lock"]])
    await must(repo, "mise", ...words);
  expect(await lock.text()).toBe(before);
});

const checked = async (own: string, tool = "") =>
  run(await published(own, tool), "mise", "run", "check", "--", "@-");

test("check of a revision passes when all is locked", async () => {
  const { code, text } = await checked("");
  expect(code, text).toBe(0);
});

const UNLOCKED =
  '[skills]\nhono = { source = "github:honojs/skills", path = "hono" }\n';
test.each([
  ["skill", UNLOCKED, "", "skill hono is not locked"],
  ["tool", "", 'tombi = "1.12.2"\n', "tombi"],
])(
  "check of a revision refuses a %s that is not locked, by name and before the setup",
  async (_kind, own, tool, words) => {
    const { code, text } = await checked(own, tool);
    expect(code).not.toBe(0);
    expect(text).toContain(words);
    expect(text).not.toContain("touch installed");
  },
);

/** Pushes a change of mise.toml to a remote of its own; `left` is what the remote has afterwards. */
async function pushed(own: string) {
  const repo = await published("");
  await must(repo, "jj", "bookmark", "create", "alpha", "-r", "@-");
  await must(repo, "jj", "git", "remote", "add", "origin", await remote());
  await must(repo, ...PUBLISH);
  await append(join(repo, "mise.toml"), `\n${own}`);
  const record = ["commit", "--", "-m", "own", "--", "mise.toml"];
  await must(repo, "mise", "run", ...record);
  const { code, text } = await run(repo, "mise", "run", "push");
  const log = ["--no-graph", "-r", "alpha@origin", "-T", "description"];
  const left = await must(repo, "jj", "log", ...log);
  return { code, text, left: left.trim() };
}

test("a push of a sound change reaches the remote", async () => {
  const { code, text, left } = await pushed('[tasks.more]\nrun = "true"\n');
  expect(code, text).toBe(0);
  expect(left).toStartWith("own\n");
});

const REPLACED = '[tasks."lint:lock"]\nrun = "true"\n';
test.each([
  [
    "push",
    "a gate replaced without a reason",
    REPLACED,
    "replaces the task of",
  ],
  ["push", "a skill that is not locked", UNLOCKED, "hono"],
  [
    "check",
    "a gate replaced without a reason",
    REPLACED,
    "replaces the task of",
  ],
])(
  "%s refuses %s before any task runs",
  async (action, _mistake, own, words) => {
    const { code, text, left } =
      action === "push"
        ? await pushed(own)
        : { ...(await checked(own)), left: "one" };
    expect(code).not.toBe(0);
    expect(text).toContain(words);
    expect(text).not.toContain("touch installed");
    expect(left).toBe("one");
  },
);

test("a pull runs the setup that it brought, not the one from before", async () => {
  const first = await published("");
  const store = await remote();
  await must(first, "jj", "bookmark", "create", "alpha", "-r", "@-");
  await must(first, "jj", "git", "remote", "add", "origin", store);
  await must(first, ...PUBLISH);
  const second = join(await mkdtemp(join(scratch, "clone-")), "repo");
  const clone = ["clone", "--colocate", "-b", "alpha", store, second];
  await must(scratch, "jj", "git", ...clone);
  // As the settings of everyone here say; the tests run without them.
  const trunk = 'revset-aliases."trunk()"';
  await must(second, "jj", "config", "set", "--repo", trunk, "alpha@origin");
  await edit(join(first, "mise.toml"), "touch installed", "touch brought");
  await must(first, "jj", "commit", "-m", "another setup");
  await must(first, "jj", "bookmark", "set", "alpha", "-r", "@-");
  await must(first, ...PUBLISH);
  await must(second, "mise", "run", "pull");
  expect(await Bun.file(join(second, "brought")).exists()).toBe(true);
});

test("a check that is told to stop leaves no folder behind", async () => {
  const repo = await published(
    '[tasks."lint:slow"]\nrun = "touch $TMPDIR/started; sleep 30"\n',
  );
  const own = await mkdtemp(join(scratch, "tmpdir-"));
  // A state folder of this check's own: its tree goes to publishing/trees below it, not to the temporary folder.
  const state = await mkdtemp(join(scratch, "state-"));
  const trees = join(state, "publishing", "trees");
  const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const child = Bun.spawn([process.execPath, program, "check", "@-"], {
    cwd: repo,
    env: { ...env, TMPDIR: own, XDG_STATE_HOME: state },
    stdout: "ignore",
    stderr: "ignore",
    timeout: 60_000,
  });
  // The report folder of a check is in the temporary folder; the tree of a check is in the state folder.
  const left = async () => ({
    temporary: (await readdir(own)).filter((name) => name.startsWith("check-")),
    trees: (await readdir(trees)).filter((name) => name.startsWith("push-")),
  });
  while (!(await Bun.file(join(own, "started")).exists())) await Bun.sleep(50);
  const running = await left();
  expect(running.temporary).toHaveLength(1);
  expect(running.trees).toHaveLength(1);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(143);
  expect(await left()).toStrictEqual({ temporary: [], trees: [] });
});
