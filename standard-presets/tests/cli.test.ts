import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

setDefaultTimeout(60_000);
const scratch = await mkdtemp(join(tmpdir(), "preset-cli-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const CLI = join(REPO_ROOT, "standard-presets/src/cli.ts");

async function run(cwd: string, ...argv: string[]) {
  const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { text: out + err, exit };
}
const preset = (...args: string[]) =>
  run(scratch, process.execPath, CLI, ...args);

/** An empty repository with the TypeScript preset applied, as `bun install` would leave it. */
async function applied(): Promise<string> {
  const repo = await mkdtemp(join(scratch, "repo-"));
  const result = await preset("apply", "typescript", "--to", repo);
  expect(result.exit, result.text).toBe(0);
  await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"));
  await mkdir(join(repo, "src"), { recursive: true });
  return repo;
}
const level = (repo: string) =>
  run(repo, "shasum", "-a", "256", "--check", "--quiet", ".oxlint/SHA256SUMS");

test("an empty repository with the preset passes its own checks", async () => {
  const repo = await applied();
  await Bun.write(join(repo, "src/a.ts"), "export const a = 1;\n");
  expect(await level(repo)).toStrictEqual({ text: "", exit: 0 });
  // As the shared lint:ts does: the copies are not the repository's to lint.
  const lint = await run(
    repo,
    process.execPath,
    "lint",
    "--ignore-pattern",
    ".oxlint",
  );
  expect(lint.exit, lint.text).toBe(0);
  const types = await run(repo, process.execPath, "check");
  expect(types.exit, types.text).toBe(0);
});

test("a cast, a leftover test.only, an import cycle, an unread promise and a type error are refused at once", async () => {
  const repo = await applied();
  const files: Record<string, string> = {
    "cast.ts": "export const n = JSON.stringify({}) as unknown as number;\n",
    "only.test.ts":
      'import { expect, test } from "bun:test";\ntest.only("one", () => {\n  expect(1).toBe(1);\n});\n',
    "one.ts":
      'import { two } from "#src/two.ts";\nexport const one = () => two;\n',
    "two.ts":
      'import { one } from "#src/one.ts";\nexport const two = () => one;\n',
    "promise.ts": "export const go = (): void => {\n  Bun.sleep(1);\n};\n",
  };
  for (const [name, text] of Object.entries(files))
    await Bun.write(join(repo, "src", name), text);
  const lint = await run(
    repo,
    process.execPath,
    "lint",
    "--deny-warnings",
    "--format=unix",
  );
  expect(lint.exit).toBe(1);
  for (const rule of [
    "cast.ts.*consistent-type-assertions",
    "only.test.ts.*no-focused-tests",
    "one.ts.*no-cycle",
    "promise.ts.*no-floating-promises",
  ])
    expect(lint.text).toMatch(new RegExp(rule, "u"));
  await Bun.write(join(repo, "src/type.ts"), 'export const n: number = "1";\n');
  const types = await run(repo, process.execPath, "check");
  expect(types.exit).not.toBe(0);
  expect(types.text).toContain("TS2322");
});

test("an edited copy is refused without dotfiles, and dotfiles sees a stale one", async () => {
  const repo = await applied();
  expect((await preset("diff", "typescript", "--to", repo)).exit).toBe(0);
  const house = join(repo, ".oxlint/house.oxlintrc.json");
  await Bun.write(
    house,
    (await Bun.file(house).text()).replace(
      '"eslint/no-var": "error"',
      '"eslint/no-var": "off"',
    ),
  );
  const refused = await level(repo);
  expect(refused.exit).toBe(1);
  expect(refused.text).toContain(".oxlint/house.oxlintrc.json: FAILED");
  const stale = await preset("diff", "typescript", "--to", repo);
  expect(stale.exit).toBe(1);
  expect(stale.text).toContain('+    "eslint/no-var": "error"');
  expect((await preset("apply", "typescript", "--to", repo)).exit).toBe(0);
  expect((await level(repo)).exit).toBe(0);
});

test("applying again keeps the repository's own files", async () => {
  const repo = await applied();
  const own = join(repo, ".oxlintrc.json");
  await Bun.write(own, '{ "extends": ["./.oxlint/house.oxlintrc.json"] }\n');
  const again = await preset("apply", "typescript", "--to", repo);
  expect(again.text).toContain("kept .oxlintrc.json: this repository's own\n");
  expect(await Bun.file(own).text()).toContain('{ "extends"');
});

test("a file the repository moved is not written again, and a template names the versions dotfiles runs", async () => {
  const repo = await applied();
  const template = await Bun.file(join(repo, "package.json")).text();
  expect(template).not.toContain('"*"');
  expect(template).toContain(`"@types/bun": "${Bun.version}"`);
  await rm(join(repo, "src/zod.ts"));
  const again = await preset("apply", "typescript", "--to", repo);
  expect(again.exit).toBe(0);
  expect(await Bun.file(join(repo, "src/zod.ts")).exists()).toBe(false);
  expect((await preset("diff", "typescript", "--to", repo)).exit).toBe(0);
});

test("apply says when the repository's formatter would rewrite the copy", async () => {
  const repo = await mkdtemp(join(scratch, "formatted-"));
  const first = await preset("apply", "publishing", "--to", repo);
  expect(first.text).toContain(
    "still to do: name .publishing/ in .prettierignore or .oxfmtrc.json, if a formatter runs here; one that rewrites the copy breaks its checksum",
  );
  expect(first.text).toContain("still to do: run mise lock");
  await Bun.write(join(repo, ".prettierignore"), ".publishing/\n");
  await Bun.write(join(repo, "mise.lock"), "lockfile_version = 6\n");
  const again = await preset("apply", "publishing", "--to", repo);
  expect(again).toStrictEqual({ text: "", exit: 0 });
});

test("applying one preset brings the other copies of the repository to the same version, and adds none", async () => {
  const repo = await mkdtemp(join(scratch, "both-"));
  for (const name of ["publishing", "typescript"])
    await preset("apply", name, "--to", repo);
  const old = join(repo, ".publishing/tasks.toml");
  await Bun.write(old, "# old\n");
  await Bun.write(join(repo, ".oxlintrc.json"), "{}\n"); // its own
  const again = await preset("apply", "typescript", "--to", repo);
  expect(again.exit, again.text).toBe(0);
  expect(again.text).toContain("updated .publishing/tasks.toml");
  expect((await preset("diff", "publishing", "--to", repo)).exit).toBe(0);
  expect(await Bun.file(join(repo, ".oxlintrc.json")).text()).toBe("{}\n");
  const alone = await mkdtemp(join(scratch, "alone-"));
  await preset("apply", "publishing", "--to", alone);
  expect(await Bun.file(join(alone, ".oxlint/tasks.toml")).exists()).toBe(
    false,
  );
});

test("a symlink on the way is refused before anything is written", async () => {
  const repo = await mkdtemp(join(scratch, "linked-"));
  const outside = await mkdtemp(join(scratch, "outside-"));
  await symlink(outside, join(repo, ".oxlint"));
  const result = await preset("apply", "typescript", "--to", repo);
  expect(result.exit).toBe(2);
  expect(result.text).toContain("symlink");
  expect(
    await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: outside })),
  ).toStrictEqual([]);
  expect(await Bun.file(join(repo, "tsconfig.json")).exists()).toBe(false);
});

test.each([
  [["apply", "typescript"], "needs --to"],
  [["apply", "nope", "--to", scratch], "unknown preset nope"],
  [["sync", "typescript", "--to", scratch], "unknown action sync"],
  [["diff", "typescript", "--to", "/no/such/dir"], "no directory at"],
])("%p is a usage error", async (args, text) => {
  const result = await preset(...args);
  expect(result.exit).toBe(2);
  expect(result.text).toContain(text);
});

test("every language preset is listed and can be applied", async () => {
  const list = await preset("list");
  const names = list.text
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[0]);
  expect(names).toStrictEqual([
    "julia",
    "latex",
    "publishing",
    "python",
    "rust",
    "typescript",
  ]);
  for (const name of names) {
    const repo = await mkdtemp(join(scratch, `${name}-`));
    const result = await preset("apply", name ?? "", "--to", repo);
    expect(result.exit, result.text).toBe(0);
    expect((await preset("diff", name ?? "", "--to", repo)).exit).toBe(0);
  }
});

test.each([
  ["julia", "Project.toml"],
  ["rust", "Cargo.toml"],
  ["python", "pyproject.toml"],
])(
  "applying %s again keeps the repository's mise.toml and manifest, and the publisher its tasks name is there",
  async (name, manifest) => {
    const repo = await mkdtemp(join(scratch, `own-${name}-`));
    expect((await preset("apply", name, "--to", repo)).exit).toBe(0);
    const sums = await run(
      repo,
      "shasum",
      "-a",
      "256",
      "--check",
      "--quiet",
      ".publishing/SHA256SUMS",
    );
    expect(sums).toStrictEqual({ text: "", exit: 0 });
    for (const file of ["mise.toml", manifest])
      await Bun.write(join(repo, file), "# the repository's own\n");
    expect((await preset("apply", name, "--to", repo)).exit).toBe(0);
    for (const file of ["mise.toml", manifest])
      expect(await Bun.file(join(repo, file)).text()).toBe(
        "# the repository's own\n",
      );
  },
);

test("stale names the repositories with an old copy, once for the publisher, and no others", async () => {
  const folder = await mkdtemp(join(scratch, "workspace-"));
  for (const [name, kind] of [
    ["current", "publishing"],
    ["old", "publishing"],
    ["level", "typescript"],
  ] as const) {
    await mkdir(join(folder, name));
    await preset("apply", kind, "--to", join(folder, name));
  }
  await mkdir(join(folder, "none"));
  await Bun.write(join(folder, "old/.publishing/publish.ts"), "// old\n");
  await Bun.write(join(folder, "level/.oxlintrc.json"), "{}\n"); // its own
  const told = await preset("stale", "--to", folder);
  expect(told.exit).toBe(1);
  expect(await preset("stale", "--only-tell", "--to", folder)).toStrictEqual({
    ...told,
    exit: 0,
  });
  expect(told.text).toBe(
    `stale copy: old publishing; tell its owner: mise run preset -- diff publishing --to ${join(folder, "old")}\n`,
  );
  expect(await preset("stale", "--to", join(folder, "absent"))).toStrictEqual({
    text: "",
    exit: 0,
  });
});

/** A jj repository whose mise.toml has the given tasks; with the publisher when it has moved to the shared way of working. */
async function tasked(
  folder: string,
  name: string,
  tasks: string[],
  moved: boolean,
): Promise<string> {
  const repo = join(folder, name);
  await mkdir(join(repo, ".jj/repo/store"), { recursive: true });
  await Bun.write(
    join(repo, "mise.toml"),
    `[tasks]\n${tasks.map((task) => `"${task}" = "true"\n`).join("")}`,
  );
  if (moved) {
    await preset("apply", "publishing", "--to", repo);
    // As whoever works there has done: mise reads the settings of the copy only then.
    await run(repo, "mise", "trust", "--quiet");
  }
  return repo;
}
const REQUIRED = "fmt f fmt:check lint test up check commit push".split(" ");

test("stale names a repository without a required task, and one that has not moved in other words", async () => {
  const folder = await mkdtemp(join(scratch, "gaps-"));
  await tasked(folder, "whole", [...REQUIRED, "pull"], true);
  await tasked(folder, "gap", REQUIRED, true);
  await tasked(folder, "before", ["build"], false);
  await Bun.write(join(folder, "workspace/.jj/repo"), "../../gap/.jj/repo");
  const { text, exit } = await preset("stale", "--to", folder);
  expect(text.trim().split("\n").toSorted()).toStrictEqual([
    "missing tasks: gap pull; mise run <name> fails there",
    "not moved to the shared tasks yet: before",
  ]);
  expect(exit).toBe(0);
});

test("whoever installs the publisher is told which tasks are still to be written", async () => {
  const folder = await mkdtemp(join(scratch, "install-"));
  const repo = await tasked(folder, "new", REQUIRED, false);
  const { text } = await preset("apply", "publishing", "--to", repo);
  expect(text).toContain("tasks still missing here: pull\n");
});

test.each(["rust", "python", "julia"])(
  "a new %s repository lacks no required task",
  async (language) => {
    const repo = await mkdtemp(join(scratch, `new-${language}-`));
    await mkdir(join(repo, ".jj/repo/store"), { recursive: true });
    const { text } = await preset("apply", language, "--to", repo);
    expect(text).toContain("wrote .publishing/tasks.toml");
    expect(text).not.toContain("missing");
    expect(text).not.toContain("could not be listed");
    await run(repo, "mise", "trust", "--quiet");
    const pull = await run(repo, "mise", "tasks", "info", "pull", "--json");
    expect(pull.text).toContain("jj git fetch");
  },
);

const byCommit = (ref: string) =>
  `[task_config]\nincludes = ["git::https://github.com/fuyutarow/dotfiles.git//standard-presets/for-typescript?ref=${ref}"]\n`;
test("stale names a repository whose commit of dotfiles is old, and raise names the published one", async () => {
  const folder = await mkdtemp(join(scratch, "commits-"));
  const settings = join(folder, "one/mise.toml");
  await Bun.write(settings, byCommit("0".repeat(40)));
  const told = `stale commit: one; tell its owner: mise run preset -- raise --to ${join(folder, "one")}`;
  const before = await preset("stale", "--to", folder);
  expect(before.exit).toBe(1);
  expect(before.text).toContain(told);
  expect((await preset("raise", "--to", join(folder, "one"))).exit).toBe(0);
  expect(await Bun.file(settings).text()).toMatch(
    /\?ref=(?!0{40})[0-9a-f]{40}"/u,
  );
  const after = await preset("stale", "--to", folder);
  expect(after.exit, after.text).toBe(0);
  await Bun.write(settings, "[tools]\n");
  expect((await preset("raise", "--to", join(folder, "one"))).exit).toBe(2);
});
