// A repository that holds no copy: one line of its mise.toml names the shared tasks by a commit of dotfiles. What is fetched is the
// checkout of these tests, from this machine; everything after that is what mise and the shared files do.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { ending } from "@dotfiles/shared/src/program.ts";

setDefaultTimeout(120_000);
const scratch = await mkdtemp(join(tmpdir(), "shared-by-commit-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const store = join(scratch, "store");
const env = {
  ...process.env,
  JJ_USER: "Fixture",
  JJ_EMAIL: "fixture@example.test",
  MISE_TRUSTED_CONFIG_PATHS: scratch,
  MISE_CACHE_DIR: join(scratch, "cache"),
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.file://${store}/.git.insteadOf`,
  GIT_CONFIG_VALUE_0: "https://github.com/fuyutarow/dotfiles.git",
};
const run = async (cwd: string, ...argv: string[]) => {
  const { code, stdout, stderr } = await ending(argv, {
    cwd,
    env,
    timeoutMs: 110_000,
  });
  return { code, text: stdout + stderr, stdout };
};

let ref = "";
beforeAll(async () => {
  for (const part of ["publishing", "typescript", "for-typescript"])
    await cp(
      join(REPO_ROOT, "standard-presets", part),
      join(store, "standard-presets", part),
      { recursive: true, verbatimSymlinks: true },
    );
  for (const words of [
    ["git", "init", "--colocate"],
    ["commit", "-m", "one"],
  ])
    expect((await run(store, "jj", ...words)).code).toBe(0);
  const id = ["log", "--no-graph", "-r", "@-", "-T", "commit_id"];
  ref = (await run(store, "jj", ...id)).stdout.trim();
});

const named = (path: string, at = ref) =>
  `git::https://github.com/fuyutarow/dotfiles.git//standard-presets/${path}?ref=${at}`;
const settings = (include: string) => `[settings]
experimental = true
lockfile_platforms = ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"]

[settings.skills]
dirs = [".agents/skills", ".claude/skills"]
prune = true

[tools]
bun = "1.5.0"
jj = "0.48.0"

[skills]
knip = { source = "github:Fandhe-AI/agent-reference-skills", path = "skills/knip", ref = "d150ecfff98b56fc63843f3e532e6294fa72883c" }

[task_config]
includes = ["${include}"]

[tasks]
# replaces lint:start -- this fixture has no README
"lint:start" = "true"
`;

/** A repository of that form, with the locks that dotfiles records for the two parts. */
async function repository(): Promise<string> {
  const repo = await mkdtemp(join(scratch, "repo-"));
  const locks = await Promise.all(
    ["typescript/skills.lock", "publishing/tools.lock"].map((lock) =>
      Bun.file(join(REPO_ROOT, "standard-presets", lock)).text(),
    ),
  );
  const [first = "", second = ""] = locks;
  const files: Record<string, string> = {
    "mise.toml": settings(named("for-typescript")),
    "mise.lock": `${first}\n${second.replace(/^lockfile_version.*$/mu, "")}`,
    ".gitignore": "/.oxlint\n/node_modules\n/.agents\n/.claude\n",
    "package.json":
      '{ "type": "module", "private": true, "imports": { "#src/*": "./src/*" } }\n',
    "tsconfig.json":
      '{ "extends": "./.oxlint/tsconfig.json", "include": ["src"] }\n',
    ".oxlintrc.json": JSON.stringify({
      extends: ["./.oxlint/house.oxlintrc.json"],
      ignorePatterns: ["node_modules"],
    }),
    "src/greeting.ts": 'export const greeting = "hello";\n',
  };
  for (const [name, content] of Object.entries(files))
    await Bun.write(join(repo, name), content);
  await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"));
  return repo;
}

/** What push and check ask before any task runs, in a process that fetches as this file does. */
async function refusals(repo: string): Promise<string> {
  const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const asked = `const { refusalsBeforeTasks } = await import(${JSON.stringify(program)}); process.stdout.write((await refusalsBeforeTasks(process.cwd())).join("\\n"));`;
  const { code, text, stdout } = await run(repo, process.execPath, "-e", asked);
  expect(code, text).toBe(0);
  return stdout;
}
const edit = async (repo: string, name: string, from: string, to: string) => {
  const file = Bun.file(join(repo, name));
  const text = await file.text();
  expect(text).toContain(from);
  await Bun.write(
    file,
    text.replace(from, () => to),
  );
};

test("the untouched repository is let through, and has one place for settings and one lock", async () => {
  const repo = await repository();
  expect(await refusals(repo)).toBe("");
  const lint = await run(repo, "mise", "run", "lint:ts");
  expect(lint.code, lint.text).toBe(0);
  const types = await run(repo, "mise", "run", "lint:types");
  expect(types.code, types.text).toBe(0);
});

test.each([
  [
    "lint:ts",
    "export const a = JSON.stringify({}) as unknown;\n",
    "no-as-cast",
  ],
  ["lint:types", 'export const a: number = "one";\n', "not assignable"],
])(
  "%s refuses through the link what it refuses from a copy",
  async (task, code, words) => {
    const repo = await repository();
    await Bun.write(join(repo, "src/greeting.ts"), code);
    const refused = await run(repo, "mise", "run", task);
    expect(refused.code).not.toBe(0);
    expect(refused.text).toContain(words);
  },
);

test.each([
  ["another Bun", 'bun = "1.5.0"', 'bun = "1.4.3"', "[tools] bun is the same"],
  ["no jj", 'jj = "0.48.0"\n', "", "[tools] jj is the same"],
  ["fewer platforms", '"linux-x64", ', "", "[settings] lockfile_platforms"],
  ["another version of the skill", "d150ecff", "aaaaaaaa", "[skills] knip"],
  [
    "a gate of its own",
    "[tasks]\n",
    '[tasks]\n"lint:ts" = "true"\n',
    "lint:ts: mise.toml replaces the task of the shared typescript/tasks.toml",
  ],
  [
    "a branch in place of a commit",
    /ref=\w+/u,
    "ref=alpha",
    "by a whole commit id",
  ],
])("push refuses %s", async (_mistake, from, to, words) => {
  const repo = await repository();
  const text = await Bun.file(join(repo, "mise.toml")).text();
  const found = typeof from === "string" ? from : (from.exec(text)?.[0] ?? "");
  await edit(repo, "mise.toml", found, to);
  expect(await refusals(repo)).toContain(words);
});

test("push refuses two versions, a copy that is left and a link that Git would record", async () => {
  const repo = await repository();
  await mkdir(join(repo, ".mise/conf.d"), { recursive: true });
  await Bun.write(join(repo, ".mise/conf.d/typescript.toml"), "");
  await edit(repo, ".gitignore", "/.oxlint\n", "");
  const said = await refusals(repo);
  expect(said).toContain(".mise/conf.d/typescript.toml is left from a copy");
  expect(said).toContain(".gitignore: name /.oxlint");
  await edit(
    repo,
    "mise.toml",
    "includes = [",
    `includes = ["${named("publishing/tasks.toml", "0".repeat(40))}", `,
  );
  expect(await refusals(repo)).toContain("name the shared tasks once");
});
