import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { consumers, named } from "#tests/consumers.ts";

setDefaultTimeout(60_000);
const { scratch, ref, run, must, typescript, remove } =
  await consumers("preset-cli");
afterAll(remove);
const CLI = join(REPO_ROOT, "standard-presets/src/cli.ts");
const preset = async (...args: string[]) => {
  const { code, text } = await run(scratch, process.execPath, CLI, ...args);
  return { text, exit: code };
};

test("a cast, a leftover test.only, an import cycle, an unread promise and a type error are refused at once", async () => {
  const repo = await typescript();
  await must(repo, "mise", "run", "link:level");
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
  expect(lint.code).toBe(1);
  for (const rule of [
    "cast.ts.*consistent-type-assertions",
    "only.test.ts.*no-focused-tests",
    "one.ts.*no-cycle",
    "promise.ts.*no-floating-promises",
  ])
    expect(lint.text).toMatch(new RegExp(rule, "u"));
  await Bun.write(join(repo, "src/type.ts"), 'export const n: number = "1";\n');
  const types = await run(repo, process.execPath, "check");
  expect(types.code).not.toBe(0);
  expect(types.text).toContain("TS2322");
});

test("applying again keeps every file that is there", async () => {
  const repo = await mkdtemp(join(scratch, "again-"));
  expect((await preset("apply", "typescript", "--to", repo)).exit).toBe(0);
  const own = join(repo, ".oxlintrc.json");
  await Bun.write(own, '{ "extends": ["./.oxlint/house.oxlintrc.json"] }\n');
  const again = await preset("apply", "typescript", "--to", repo);
  expect(again.text).toContain("kept .oxlintrc.json: this repository's own\n");
  expect(again.text).not.toContain("wrote");
  expect(await Bun.file(own).text()).toContain('{ "extends"');
});

test("a template names the versions dotfiles runs and the published commit", async () => {
  const repo = await mkdtemp(join(scratch, "versions-"));
  expect((await preset("apply", "typescript", "--to", repo)).exit).toBe(0);
  const packages = await Bun.file(join(repo, "package.json")).text();
  expect(packages).not.toContain('"*"');
  expect(packages).toContain(`"@types/bun": "${Bun.version}"`);
  const settings = await Bun.file(join(repo, "mise.toml")).text();
  expect(settings).not.toContain("*");
  expect(settings).toMatch(/for-typescript\?ref=[0-9a-f]{40}"/u);
});

test("a symlink on the way is refused before anything is written", async () => {
  const repo = await mkdtemp(join(scratch, "linked-"));
  const outside = await mkdtemp(join(scratch, "outside-"));
  await symlink(outside, join(repo, "src"));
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
  [["apply", "typescript", "--to", "/no/such/dir"], "no directory at"],
])("%p is a usage error", async (args, text) => {
  const result = await preset(...args);
  expect(result.exit).toBe(2);
  expect(result.text).toContain(text);
});

test("every language is listed and can be applied", async () => {
  const list = await preset("list");
  const names = list.text
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[0] ?? "");
  expect(names).toStrictEqual([
    "julia",
    "latex",
    "python",
    "rust",
    "typescript",
  ]);
  for (const name of names) {
    const repo = await mkdtemp(join(scratch, `${name}-`));
    const result = await preset("apply", name, "--to", repo);
    expect(result.exit, result.text).toBe(0);
  }
});

/** A jj repository, as far as stale looks. */
async function repository(folder: string, name: string, settings: string) {
  await mkdir(join(folder, name, ".jj/repo/store"), { recursive: true });
  await Bun.write(join(folder, name, "mise.toml"), settings);
}
const including = (at: string) =>
  `[settings]\nexperimental = true\n[task_config]\nincludes = ["${named("publishing/tasks.toml", at)}"]\n[tasks]\n`;

test("stale names the repositories that hold copies or an older commit, and no others", async () => {
  const folder = await mkdtemp(join(scratch, "workspace-"));
  const applied = join(folder, "current");
  await mkdir(applied);
  expect((await preset("apply", "rust", "--to", applied)).exit).toBe(0);
  await Bun.write(join(folder, "old/mise.toml"), including("0".repeat(40)));
  await Bun.write(join(folder, "copies/.publishing/publish.ts"), "// old\n");
  await mkdir(join(folder, "none"));
  const told = await preset("stale", "--to", folder);
  expect(told.exit).toBe(1);
  expect(told.text.trim().split("\n").toSorted()).toStrictEqual([
    "behind: old; mise run up there takes the published dotfiles",
    'holds copies: copies; they get no change any more. To follow dotfiles: "From copies to a commit" in standard-presets/README.md',
  ]);
  expect(await preset("stale", "--only-tell", "--to", folder)).toStrictEqual({
    ...told,
    exit: 0,
  });
  expect(await preset("stale", "--to", join(folder, "absent"))).toStrictEqual({
    text: "",
    exit: 0,
  });
});

const OWN = "fmt f fmt:check test up".split(" ");
const tasks = (names: string[]) =>
  names.map((task) => `"${task}" = "true"\n`).join("");

test("stale names a repository without a required task, and one that has not moved in other words", async () => {
  const folder = await mkdtemp(join(scratch, "gaps-"));
  await repository(folder, "whole", including(ref) + tasks(OWN));
  await repository(folder, "gap", including(ref) + tasks(OWN.slice(0, -1)));
  await repository(folder, "before", `[tasks]\n${tasks(["build"])}`);
  await Bun.write(join(folder, "workspace/.jj/repo"), "../../gap/.jj/repo");
  const { text } = await preset("stale", "--to", folder);
  const said = text.split("\n").filter((line) => /tasks/u.test(line));
  expect(said.toSorted()).toStrictEqual([
    "missing tasks: gap up; mise run <name> fails there",
    "not moved to the shared tasks yet: before",
  ]);
});

test.each(["rust", "python", "julia", "typescript"])(
  "a new %s repository lacks no required task",
  async (language) => {
    const folder = await mkdtemp(join(scratch, `new-${language}-`));
    await repository(folder, "one", "");
    const one = join(folder, "one");
    await rm(join(one, "mise.toml"));
    expect((await preset("apply", language, "--to", one)).exit).toBe(0);
    const settings = Bun.file(join(one, "mise.toml"));
    await Bun.write(
      settings,
      (await settings.text()).replace(/\?ref=[0-9a-f]{40}/u, `?ref=${ref}`),
    );
    expect((await preset("stale", "--to", folder)).text).not.toContain("tasks");
  },
);
