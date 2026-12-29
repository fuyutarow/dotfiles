// The copy brings agent skills, and a machine that may not fetch them still passes. What lint:lock refuses is in refused-mistakes.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { ending } from "@dotfiles/shared/src/program.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const scratch = await mkdtemp(join(tmpdir(), "shared-lock-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const env = {
  ...process.env,
  JJ_USER: "Fixture",
  JJ_EMAIL: "fixture@example.test",
  MISE_CONFIG_DIR: join(scratch, "settings"),
  MISE_DATA_DIR: join(scratch, "data"),
  MISE_CACHE_DIR: join(scratch, "cache"),
  MISE_STATE_DIR: join(scratch, "state"),
  MISE_CEILING_PATHS: scratch,
  MISE_TRUSTED_CONFIG_PATHS: scratch,
  // As on the machines of a CI: the skills are not there and nobody may fetch them.
  MISE_SKILLS_FETCH: "false",
};

async function apply(preset: string, repo: string): Promise<void> {
  const cli = join(REPO_ROOT, "standard-presets/src/cli.ts");
  const applied = await ending(
    [process.execPath, cli, "apply", preset, "--to", repo],
    { cwd: repo, env, timeoutMs: 30_000 },
  );
  expect(applied.code, applied.stderr).toBe(0);
}

/** A repository that took the preset. */
async function repository(): Promise<string> {
  const repo = await mkdtemp(join(scratch, "repo-"));
  await Bun.write(
    join(repo, "mise.toml"),
    '[task_config]\nincludes = [".publishing/tasks.toml", ".oxlint/tasks.toml"]\n',
  );
  await apply("typescript", repo);
  await apply("publishing", repo);
  return repo;
}

/** What this machine has installed is used, so that no test fetches it again. */
const installed = {
  ...env,
  MISE_DATA_DIR:
    process.env["MISE_DATA_DIR"] ?? join(homedir(), ".local/share/mise"),
};

async function mise(repo: string, ...words: string[]) {
  const { code, stdout, stderr } = await ending(["mise", ...words], {
    cwd: repo,
    env: installed,
    timeoutMs: 30_000,
  });
  return { code, text: stdout + stderr };
}

test("a repository that only took the copy passes, and installs without the network", async () => {
  const repo = await repository();
  for (const words of [
    ["run", "lint:lock"],
    ["run", "lint:publishing"],
    ["install"],
  ]) {
    const result = await mise(repo, ...words);
    expect(result.code, result.text).toBe(0);
  }
}, 60_000);

test.each([
  ["names no platforms", ""],
  [
    "names the same platforms",
    '[settings]\nlockfile_platforms = ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"]\n',
  ],
])(
  "an install leaves the locks of the copies as they are in a repository that %s",
  async (_kind, own) => {
    const repo = await repository();
    const settings = Bun.file(join(repo, "mise.toml"));
    await Bun.write(settings, `${own}${await settings.text()}`);
    const locks = [".config/mise/mise.lock", ".mise/mise.lock"].map((name) =>
      Bun.file(join(repo, name)),
    );
    const read = () => Promise.all(locks.map((lock) => lock.text()));
    const before = await read();
    for (const words of [
      ["install"],
      ["install"],
      ["run", "lint:publishing"],
    ]) {
      const result = await mise(repo, ...words);
      expect(result.code, result.text).toBe(0);
    }
    expect(await read()).toStrictEqual(before);
    const sums = [
      process.execPath,
      ".publishing/publish.ts",
      "sums",
      ".publishing/SHA256SUMS",
    ];
    const compare = () => ending(sums, { cwd: repo, env, timeoutMs: 30_000 });
    expect((await compare()).code).toBe(0);
    await Bun.write(join(repo, ".config/mise/mise.lock"), `${before[0]}#\n`);
    expect((await compare()).stderr).toContain(
      ".config/mise/mise.lock: FAILED; an install rewrote it: delete lockfile_platforms, bun and jj",
    );
  },
  60_000,
);

const PUBLISH = [process.execPath, ".publishing/publish.ts"];

/** A jj repository whose setup installs, as the shared one does, and writes the lock where it may. */
async function published(own: string): Promise<string> {
  const repo = await mkdtemp(join(scratch, "tree-"));
  await apply("publishing", repo);
  await Bun.write(
    join(repo, "mise.toml"),
    `[settings]
experimental = true

[task_config]
includes = [".publishing/tasks.toml"]

[tasks]
setup = "touch installed"
"fmt:check" = "true"
# replaces lint:start -- this fixture has no README
"lint:start" = "true"
test = "true"

${own}`,
  );
  await Bun.write(join(repo, "mise.lock"), "lockfile_version = 6\n");
  await Bun.write(join(repo, ".gitignore"), "installed\n");
  for (const words of [
    ["git", "init", "--colocate"],
    ["commit", "-m", "one"],
  ]) {
    const done = await ending(["jj", ...words], {
      cwd: repo,
      env,
      timeoutMs: 30_000,
    });
    expect(done.code, done.stderr).toBe(0);
  }
  return repo;
}

async function checked(own: string) {
  const { code, stdout, stderr } = await ending([...PUBLISH, "check", "@-"], {
    cwd: await published(own),
    env,
    timeoutMs: 60_000,
  });
  return { code, text: stdout + stderr };
}

test("check of a revision passes when all is locked", async () => {
  const { code, text } = await checked("");
  expect(code, text).toBe(0);
}, 90_000);

test.each([
  [
    "skill",
    '[skills]\nhono = { source = "github:honojs/skills", path = "hono" }\n',
    "hono",
  ],
  ["tool", '[tools]\ntombi = "1.12.2"\n', "tombi"],
])(
  "check of a revision refuses a %s that is not locked, by name and before the setup",
  async (_kind, own, name) => {
    const { code, text } = await checked(own);
    expect(code).not.toBe(0);
    expect(text).toContain(name);
    expect(text).not.toContain("touch installed");
  },
  90_000,
);

async function jj(cwd: string, ...words: string[]): Promise<string> {
  const done = await ending(["jj", ...words], { cwd, env, timeoutMs: 30_000 });
  expect(done.code, done.stderr).toBe(0);
  return done.stdout;
}

/** Pushes a change of mise.toml to a remote of its own; `left` is what the remote has afterwards. */
async function pushed(own: string) {
  const repo = await published("");
  const origin = await mkdtemp(join(scratch, "origin-"));
  await jj(origin, "git", "init", "--no-colocate");
  await jj(repo, "bookmark", "create", "alpha", "-r", "@-");
  const store = join(origin, ".jj/repo/store/git");
  await jj(repo, "git", "remote", "add", "origin", store);
  await jj(repo, "git", "push", "--remote", "origin", "--bookmark", "alpha");
  const settings = Bun.file(join(repo, "mise.toml"));
  await Bun.write(settings, `${await settings.text()}\n${own}`);
  // The owner, whoever runs the tests: a session is refused in a shared checkout.
  const owner = { ...env, CLAUDE_CODE_SESSION_ID: "", CODEX_SESSION_ID: "" };
  const run = (...words: string[]) =>
    ending([...PUBLISH, ...words], {
      cwd: repo,
      env: owner,
      timeoutMs: 60_000,
    });
  const recorded = await run("commit", "-m", "own", "--", "mise.toml");
  expect(recorded.code, recorded.stderr).toBe(0);
  const { code, stdout, stderr } = await run("push");
  const left = await jj(
    repo,
    "log",
    "--no-graph",
    "-r",
    "alpha@origin",
    "-T",
    "description",
  );
  return { code, text: stdout + stderr, left: left.trim() };
}

test("a push of a sound change reaches the remote", async () => {
  const { code, text, left } = await pushed('[tasks.more]\nrun = "true"\n');
  expect(code, text).toBe(0);
  expect(left).toStartWith("own\n");
}, 90_000);

const REPLACED = '[tasks."lint:publishing"]\nrun = "true"\n';
const UNLOCKED =
  '[skills]\nhono = { source = "github:honojs/skills", path = "hono" }\n';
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
  90_000,
);

test("a pull runs the setup that it brought, not the one from before", async () => {
  const first = await published("");
  const origin = await mkdtemp(join(scratch, "origin-"));
  await jj(origin, "git", "init", "--no-colocate");
  const store = join(origin, ".jj/repo/store/git");
  await jj(first, "bookmark", "create", "alpha", "-r", "@-");
  await jj(first, "git", "remote", "add", "origin", store);
  const publish = ["git", "push", "--remote", "origin", "--bookmark", "alpha"];
  await jj(first, ...publish);
  const second = join(await mkdtemp(join(scratch, "clone-")), "repo");
  await jj(scratch, "git", "clone", "--colocate", "-b", "alpha", store, second);
  // As the settings of everyone here say; the tests run without them.
  const trunk = 'revset-aliases."trunk()"';
  await jj(second, "config", "set", "--repo", trunk, "alpha@origin");
  const settings = Bun.file(join(first, "mise.toml"));
  await Bun.write(
    settings,
    (await settings.text()).replace("touch installed", "touch brought"),
  );
  await jj(first, "commit", "-m", "another setup");
  await jj(first, "bookmark", "set", "alpha", "-r", "@-");
  await jj(first, ...publish);
  const pulled = await ending(["mise", "run", "pull"], {
    cwd: second,
    env: installed,
    timeoutMs: 60_000,
  });
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(await Bun.file(join(second, "brought")).exists()).toBe(true);
}, 90_000);

test("a check that is told to stop leaves no folder behind", async () => {
  const repo = await published(
    '[tasks."lint:slow"]\nrun = "touch $TMPDIR/started; sleep 30"\n',
  );
  const own = await mkdtemp(join(scratch, "tmpdir-"));
  const child = Bun.spawn([...PUBLISH, "check", "@-"], {
    cwd: repo,
    env: { ...env, TMPDIR: own },
    stdout: "ignore",
    stderr: "ignore",
    timeout: 60_000,
  });
  const taken = async (): Promise<string[]> =>
    (await readdir(own)).filter((name) => /^(?:push|check)-/u.test(name));
  while (!(await Bun.file(join(own, "started")).exists())) await Bun.sleep(50);
  expect(await taken()).toHaveLength(2);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(143);
  expect(await taken()).toStrictEqual([]);
}, 90_000);
