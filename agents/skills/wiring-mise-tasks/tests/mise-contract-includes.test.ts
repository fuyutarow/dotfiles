// An included task file that is not there: mise lists the other tasks and says nothing.
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTRACT = fileURLToPath(
  import.meta.resolve("#scripts/mise-contract.ts"),
);
const root = await mkdtemp(join(tmpdir(), "mise-contract-includes-"));
afterAll(() => rm(root, { recursive: true, force: true }));

test("an included file that is not there is refused by name, one that is there is not", async () => {
  await Bun.write(
    join(root, "mise.toml"),
    '[task_config]\nincludes = ["shared/tasks.toml", "gone/tasks.toml", "more"]\n[tasks]\nlint = "true"\n',
  );
  await Bun.write(join(root, "shared/tasks.toml"), '[pull]\nrun = "true"\n');
  await Bun.write(join(root, "more/x.toml"), '[test]\nrun = "true"\n');
  const child = Bun.spawn([process.execPath, CONTRACT, root], {
    env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([child.stdout.text(), child.exited]);
  expect(code).toBe(1);
  expect(out.match(/^FAIL {2}includes: .*$/gmu)).toStrictEqual([
    expect.stringContaining("gone/tasks.toml is not there"),
  ]);
});

test("a task without a run that an included file has too is refused; one with a run replaces it", async () => {
  const repo = join(root, "joined");
  await Bun.write(
    join(repo, "mise.toml"),
    `[task_config]
includes = ["shared.toml"]
[tasks]
check = { depends = ["lint"] }
push = { run = [], depends = ["lint"] }
pull = "true"
lint = { depends = ["check"] }
`,
  );
  await Bun.write(
    join(repo, "shared.toml"),
    ["check", "push", "pull"]
      .map((name) => `[${name}]\nrun = "true"\n`)
      .join(""),
  );
  const child = Bun.spawn([process.execPath, CONTRACT, repo], {
    env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([child.stdout.text(), child.exited]);
  expect(code).toBe(1);
  expect(
    [...out.matchAll(/^FAIL {2}joined: task '(\w+)'/gmu)].map(
      ([, name]) => name,
    ),
  ).toStrictEqual(["check", "push"]);
});

/** The task that the contract refuses as joined, in a repository with this line of its own and this shared check:parts. */
const joinedIn = async (name: string, own: string, shared: string) => {
  const repo = join(root, name);
  await Bun.write(
    join(repo, "mise.toml"),
    `[task_config]\nincludes = ["shared.toml"]\n[tasks]\nfloor = "true"\n${own}\n`,
  );
  await Bun.write(
    join(repo, "shared.toml"),
    `[setup]\nrun = "true"\n[test]\nrun = "true"\n["check:parts"]\n${shared}\n`,
  );
  const child = Bun.spawn([process.execPath, CONTRACT, repo], {
    env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await child.stdout.text();
  return /^FAIL {2}joined: task '([^']+)'/mu.exec(out)?.[1];
};

test("depends joined to a check:parts that installs first would start before it, so they are refused; test takes them", async () => {
  const installs = 'run = [{ task = "setup" }, { task = "test" }]';
  const added = '"check:parts" = { depends = ["floor"] }';
  expect(await joinedIn("early", added, installs)).toBe("check:parts");
  expect(
    await joinedIn("late", 'test = { depends = ["floor"] }', installs),
  ).toBeUndefined();
  // An older copy has no run there, and nothing starts too early.
  expect(await joinedIn("older", added, 'depends = ["test"]')).toBeUndefined();
});
