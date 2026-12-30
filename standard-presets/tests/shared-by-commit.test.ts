// What naming one commit of dotfiles promises a repository, each promise tried: it stays on its version, it needs no checkout of dotfiles, a
// file that is gone from the cache of mise is no passed check, and an agent skill that cannot be fetched stops nothing.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdir, readlink, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { append, consumers, edit, named } from "#tests/consumers.ts";

setDefaultTimeout(120_000);
const {
  ref,
  store,
  run,
  runWith,
  must,
  publish,
  typescript,
  refusals,
  remove,
} = await consumers("shared-by-commit");
afterAll(remove);

test("a new repository is let through, and its checks refuse what the shared level refuses", async () => {
  const repo = await typescript();
  expect(await refusals(repo)).toStrictEqual([]);
  await must(repo, "mise", "run", "lint:ts");
  await must(repo, "mise", "run", "lint:types");
  for (const [task, code, words] of [
    [
      "lint:ts",
      "export const a = JSON.stringify({}) as unknown;\n",
      "no-as-cast",
    ],
    ["lint:types", 'export const a: number = "one";\n', "not assignable"],
  ] as const) {
    await Bun.write(join(repo, "src/greeting.ts"), code);
    const refused = await run(repo, "mise", "run", task);
    expect(refused.code).not.toBe(0);
    expect(refused.text).toContain(words);
  }
});

test.each([
  [
    "another Bun",
    'bun = "1.5.0"',
    'bun = "1.4.3"',
    "[tools] bun is the same in every repository",
  ],
  ["no jj", 'jj = "0.48.0"\n', "", "[tools] jj is the same"],
  [
    "no word that the shared tasks may be read",
    "experimental = true\n",
    "",
    "[settings] experimental = true lets it",
  ],
  ["fewer platforms", '"linux-x64",', "", "[settings] lockfile_platforms"],
  [
    "a gate of its own",
    "[tasks]\n",
    '[tasks]\n"lint:ts" = "true"\n',
    "lint:ts: mise.toml replaces the task of the shared typescript/tasks.toml",
  ],
  ["a branch in place of a commit", ref, "alpha", "by a whole commit id"],
])("push refuses %s", async (_mistake, from, to, words) => {
  const repo = await typescript();
  await edit(join(repo, "mise.toml"), from, to);
  expect((await refusals(repo)).join("\n")).toContain(words);
});

test("push refuses two versions, a copy that is left and a link that Git would record", async () => {
  const repo = await typescript();
  await mkdir(join(repo, ".mise/conf.d"), { recursive: true });
  await Bun.write(join(repo, ".mise/conf.d/typescript.toml"), "");
  await edit(join(repo, ".gitignore"), "/.oxlint\n", "");
  const said = (await refusals(repo)).join("\n");
  expect(said).toContain(".mise/conf.d/typescript.toml is left from a copy");
  expect(said).toContain(".gitignore: name /.oxlint");
  await edit(
    join(repo, "mise.toml"),
    "includes = [",
    `includes = ["${named("publishing/tasks.toml", "0".repeat(40))}", `,
  );
  expect((await refusals(repo)).join("\n")).toContain(
    "name the shared tasks once",
  );
});

test("push refuses when mise has dropped a shared file from its cache, where lint alone passes what it should refuse", async () => {
  const repo = await typescript();
  await Bun.write(
    join(repo, "src/greeting.ts"),
    "export const greeting: number = 'one';\n",
  );
  expect((await run(repo, "mise", "run", "lint")).code).not.toBe(0);
  const tasks = join(await readlink(join(repo, ".oxlint")), "tasks.toml");
  const kept = await Bun.file(tasks).text();
  await rm(tasks);
  // When this fails, mise notices the loss itself, and the question in publish.ts can go.
  await must(repo, "mise", "run", "lint");
  expect((await refusals(repo)).join("\n")).toContain(
    "typescript/tasks.toml: gone from the cache of mise",
  );
  await Bun.write(tasks, kept);
  expect(await refusals(repo)).toStrictEqual([]);
});

test("a new commit of dotfiles changes nothing here until mise run up:shared names it", async () => {
  const repo = await typescript();
  const config = join(repo, "mise.toml");
  const task = "standard-presets/publishing/tasks.toml";
  const tools = "standard-presets/publishing/tools.toml";
  const before = await Promise.all(
    [task, tools].map((name) => Bun.file(join(store, name)).text()),
  );
  await append(join(store, task), '\n["lint:new"]\nrun = "exit 7"\n');
  await edit(join(store, tools), '"macos-arm64", ', "");
  const newest = await publish();
  const names = () => must(repo, "mise", "tasks", "ls", "--hidden");
  expect(await names()).not.toContain("lint:new");
  expect(await refusals(repo)).toStrictEqual([]);
  await append(config, "# its own remark\n");

  await must(repo, "mise", "run", "up:shared");
  const text = await Bun.file(config).text();
  expect(text).toContain(`?ref=${newest}"`);
  expect(text).toContain("# its own remark\n");
  expect(await names()).toContain("lint:new");
  expect(await refusals(repo)).toStrictEqual([]);
  await must(repo, "mise", "run", "fmt:check");
  expect(text).toMatch(
    /lockfile_platforms = \["linux-x64", "linux-arm64", "macos-x64"\]/u,
  );
  expect(await must(repo, "mise", "run", "up:shared")).toContain(
    "is the newest dotfiles",
  );
  for (const [index, name] of [task, tools].entries())
    await Bun.write(join(store, name), before[index] ?? "");
  await publish();
});

test("the link to the shared level that jj recorded is forgotten by the next task or commit, and push refuses one in a commit", async () => {
  const repo = await typescript();
  const link = join(repo, ".oxlint");
  const recorded = async () =>
    (await must(repo, "jj", "file", "list")).split("\n").includes(".oxlint");
  await must(repo, "jj", "git", "init", "--colocate");
  // As in a repository that held copies there: the link comes while Git does not ignore it yet.
  await edit(join(repo, ".gitignore"), "/.oxlint\n", "");
  await Bun.write(join(link, "tasks.toml"), "");
  await must(repo, "jj", "commit", "-m", "copies");
  await rm(link, { recursive: true });
  await must(repo, "mise", "run", "link:level");
  expect(await recorded()).toBe(true);
  await append(join(repo, ".gitignore"), "/.oxlint\n");
  expect(await recorded()).toBe(true);
  expect((await refusals(repo)).join("\n")).toContain(".oxlint is recorded");

  await must(
    repo,
    "mise",
    "run",
    "commit",
    "--",
    "-m",
    "x",
    "--",
    ".gitignore",
  );
  expect(await recorded()).toBe(false);
  expect(await refusals(repo)).toStrictEqual([]);
  // The same without a commit: whatever reads the level makes the link first.
  await edit(join(repo, ".gitignore"), "/.oxlint\n", "");
  expect(await recorded()).toBe(true);
  await append(join(repo, ".gitignore"), "/.oxlint\n");
  await must(repo, "mise", "run", "lint:ts");
  expect(await recorded()).toBe(false);
});

test("a skill that cannot be fetched is told, and stops neither the setup nor a check", async () => {
  const repo = await typescript();
  await append(
    join(repo, "mise.toml"),
    `
[settings.skills]
dirs = [".agents/skills"]

[skills]
absent = { source = "git::file://${store}/none.git", path = "none" }
`,
  );
  const config = Bun.file(join(repo, "mise.toml"));
  await Bun.write(
    config,
    (await config.text()).replace('setup = "true"\n', ""),
  );
  await rm(join(repo, "node_modules"));
  await must(repo, "bun", "install", "--lockfile-only");
  // Said here, since the check that runs this test has turned it off.
  const { code, text } = await runWith(
    { MISE_SKILLS_FETCH: "true" },
    repo,
    "mise",
    "run",
    "setup",
  );
  expect(code, text).toBe(0);
  expect(text).toContain("some agent skills are missing");
  // As in the checkout of a push, and on a machine that wants none.
  const silent = await runWith(
    { MISE_SKILLS_FETCH: "false" },
    repo,
    "mise",
    "run",
    "setup",
  );
  expect(silent.code, silent.text).toBe(0);
  expect(silent.text).not.toContain("some agent skills are missing");
});

test("a repository that has to outlive dotfiles holds the folder itself, and passes without any address of dotfiles", async () => {
  const repo = await typescript();
  for (const part of ["publishing", "typescript", "for-typescript"])
    await cp(
      join(REPO_ROOT, "standard-presets", part),
      join(repo, "standard-presets", part),
      { recursive: true, verbatimSymlinks: true },
    );
  await symlink("standard-presets/typescript", join(repo, ".oxlint"));
  await edit(
    join(repo, ".oxlintrc.json"),
    '"ignorePatterns": [',
    '"ignorePatterns": ["standard-presets", ',
  );
  await edit(
    join(repo, "mise.toml"),
    named("for-typescript", ref),
    "standard-presets/for-typescript",
  );
  expect(await refusals(repo)).toStrictEqual([]);
  const linted = await runWith(
    { GIT_CONFIG_COUNT: "0", MISE_OFFLINE: "1" },
    repo,
    "mise",
    "run",
    "lint:ts",
  );
  expect(linted.code, linted.text).toBe(0);
  await Bun.write(join(repo, "src/greeting.ts"), "let a = 1 as unknown;\n");
  expect((await run(repo, "mise", "run", "lint:ts")).code).not.toBe(0);
});
