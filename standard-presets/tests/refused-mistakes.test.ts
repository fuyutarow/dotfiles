// What every repository refuses before a push, as a list: a new repository that includes the two copies, with one mistake at a time.
// Each case names the words that show it was refused for that mistake; the untouched repository passes.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { ending } from "@dotfiles/shared/src/program.ts";
import { refusalsBeforeTasks } from "#root/publishing/publish.ts";

setDefaultTimeout(120_000);
const scratch = await mkdtemp(join(tmpdir(), "refused-mistakes-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const run = (cwd: string, ...argv: string[]) =>
  ending(argv, {
    cwd,
    env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: cwd },
    timeoutMs: 110_000,
  });

/** A repository as the README makes it, with one program that a task starts, and its test. */
async function repository(): Promise<string> {
  const repo = await mkdtemp(join(scratch, "repo-"));
  for (const preset of ["typescript", "publishing"]) {
    const applied = await run(
      repo,
      process.execPath,
      join(REPO_ROOT, "standard-presets/src/cli.ts"),
      "apply",
      preset,
      "--to",
      repo,
    );
    expect(applied.code, applied.stderr).toBe(0);
  }
  await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"));
  await rm(join(repo, "src/zod.ts"));
  const files: Record<string, string> = {
    // What mise lock writes for the template, which declares no tool of its own.
    "mise.lock": "lockfile_version = 6\n",
    "package.json":
      '{ "type": "module", "private": true, "imports": { "#src/*": "./src/*" } }\n',
    "tools/hello.ts":
      'import { greeting } from "#src/greeting.ts";\n\nprocess.stdout.write(`${greeting}\\n`);\n',
    "src/greeting.ts": 'export const greeting = "hello";\n',
    "README.md":
      '# Repository\n\n```bash\ncommand -v mise || { curl -fsSL https://mise.run | sh; export PATH="$HOME/.local/bin:$PATH"; }\nmise bootstrap --from https://github.com/example/repository.git --from-dir ~/Workspace/repository --only task\n```\n',
    // Requests that agents keep are left as they were sent; what else is left out joins that.
    ".agents/tickets/a.md": "#  Sent\n\n\n\n*  so\n",
    "records/a.md": "#  Kept\n\n\n\n*  so\n",
    "bunfig.toml":
      '[fmt]\nignorePatterns = ["records", "*.json", "*.jsonc", "src/zod.ts"]\n',
  };
  for (const [name, content] of Object.entries(files))
    await Bun.write(join(repo, name), content);
  const config = join(repo, "mise.toml");
  await Bun.write(
    config,
    `${await Bun.file(config).text()}\n[tasks]\nhello = "bun tools/hello.ts"\nsetup = "true"\n`,
  );
  await Bun.write(
    join(repo, ".oxlintrc.json"),
    JSON.stringify({
      extends: ["./.oxlint/house.oxlintrc.json"],
      ignorePatterns: ["node_modules", "src/zod.ts"],
    }),
  );
  return repo;
}
const gate = (repo: string) =>
  run(repo, "mise", "run", "--continue-on-error", "push:check");
const append = async (path: string, more: string): Promise<void> => {
  await Bun.write(path, `${await Bun.file(path).text()}${more}`);
};

test("the untouched repository passes, and reads every gate from the copies", async () => {
  const repo = await repository();
  const passed = await gate(repo);
  expect(passed.stdout + passed.stderr).not.toContain("ERROR");
  expect(passed.code).toBe(0);
  expect(await refusalsBeforeTasks(repo)).toStrictEqual([]);
});

test.each([
  ["[tools]", 'bun = "1.4"', "bun"],
  ["[tools]", 'bun = "1.4.3"', "bun"],
  ["[tools]", 'bun = "latest"', "bun"],
  ["[tools]", 'jj = "0.46"', "jj"],
  ["[settings]", 'lockfile_platforms = ["linux-x64"]', "lockfile_platforms"],
])(
  "push refuses a mise.toml that declares in %s what the copy does: %s",
  async (table, line, name) => {
    const repo = await repository();
    await append(join(repo, "mise.toml"), `\n${table}\n${line}\n`);
    expect((await refusalsBeforeTasks(repo)).join("\n")).toContain(
      `${table} ${name}: .config/mise/conf.d/publishing.toml holds it`,
    );
  },
);

test("push asks for the lock although no copy brings the task lint:lock", async () => {
  const repo = await repository();
  const tasks = Bun.file(join(repo, ".publishing/tasks.toml"));
  const kept = (await tasks.text()).replace(
    /\["lint:lock"\]\n[\s\S]*?\n\n/u,
    "",
  );
  expect(kept).not.toContain('["lint:lock"]');
  await Bun.write(join(repo, ".publishing/tasks.toml"), kept);
  expect(await refusalsBeforeTasks(repo)).toStrictEqual([]);
  await append(join(repo, "mise.toml"), '\n[tools]\nshfmt = "3.8.0"\n');
  expect((await refusalsBeforeTasks(repo)).join("\n")).toContain("shfmt");
});

test("dotfiles runs on the Bun that it gives to every repository", async () => {
  const [own, given] = await Promise.all(
    ["mise.toml", "standard-presets/publishing/tools.toml"].map(
      async (name): Promise<{ tools?: { bun?: string } }> =>
        Bun.TOML.parse(await Bun.file(join(REPO_ROOT, name)).text()),
    ),
  );
  expect(given?.tools?.bun).toBe(own?.tools?.bun ?? "");
});

const CODE = "src/greeting.ts";
// In two parts, or the ban on suppressions in this repository meets it.
const SUPPRESS = ["eslint", "disable-next-line"].join("-");
test.concurrent.each([
  [
    "an agent skill that is not locked",
    "mise.toml",
    '\n[skills]\nhono = { source = "github:honojs/skills", path = "hono" }\n',
    "skill hono is not locked",
  ],
  [
    "an edited copy of the declared agent skills",
    ".mise/conf.d/typescript.toml",
    "\n",
    ".mise/conf.d/typescript.toml: FAILED",
  ],
  [
    "an edited copy of their lock",
    ".mise/mise.lock",
    "\n",
    ".mise/mise.lock: FAILED",
  ],
  ["a type error", CODE, '\nexport const n: number = "x";\n', "TS2322"],
  [
    "a promise that nobody awaits",
    CODE,
    "\nexport const go = (): void => {\n  Promise.resolve(1);\n};\n",
    "no-floating-promises",
  ],
  [
    "a suppression that hides nothing",
    CODE,
    "\n// " + SUPPRESS + " no-debugger\nexport const n = 1;\n",
    `Unused ${SUPPRESS.slice(0, 14)} directive`,
  ],
  [
    "try",
    CODE,
    "\nexport const go = (): number => {\n  try {\n    return 1;\n  } finally {\n    go();\n  }\n};\n",
    "house(no-try)",
  ],
  [
    "a relative import",
    "tools/hello.ts",
    'import "./other.ts";\n',
    "house(no-relative-import)",
  ],
  [
    "TypeScript that is not formatted",
    CODE,
    "export   const n=1\n",
    "src/greeting.ts",
  ],
  [
    "Markdown that is not formatted",
    "README.md",
    "\n\n\n*   one\n* two\n",
    "README.md",
  ],
  [
    "an edited copy of the publisher",
    ".publishing/publish.ts",
    "// mine\n",
    ".publishing/publish.ts: FAILED",
  ],
  [
    "an edited copy of the shared tasks",
    ".oxlint/tasks.toml",
    "# mine\n",
    ".oxlint/tasks.toml: FAILED",
  ],
])("%s is refused", async (_what, path, more, said) => {
  const repo = await repository();
  await append(join(repo, path), more);
  const refused = await gate(repo);
  expect(refused.code).not.toBe(0);
  expect(refused.stdout + refused.stderr).toContain(said);
});

test.concurrent.each(["src/unused.ts", "tools/unused.ts"])(
  "a file that nothing reaches is refused: %s",
  async (path) => {
    const repo = await repository();
    await Bun.write(join(repo, path), "export const unused = 1;\n");
    const refused = await gate(repo);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(path);
  },
);

test("a check of the repository's own that fails is refused without being listed anywhere", async () => {
  const repo = await repository();
  await append(join(repo, "mise.toml"), '"lint:own" = "echo mine; exit 3"\n');
  expect((await gate(repo)).code).not.toBe(0);
});

test("a gate replaced by a weaker task is refused; with a reason, or by a task that is no gate, it is not", async () => {
  const repo = await repository();
  const config = join(repo, "mise.toml");
  const before = await Bun.file(config).text();
  await append(config, '"lint:ts" = "true"\n');
  const [found, ...others] = await refusalsBeforeTasks(repo);
  expect(found).toContain("lint:ts: mise.toml replaces the task of .oxlint");
  expect(others).toHaveLength(0);
  await append(config, "# replaces lint:ts -- \n");
  expect(await refusalsBeforeTasks(repo)).toHaveLength(1);
  await append(config, "# replaces lint:ts -- another linter does it\n");
  expect(await refusalsBeforeTasks(repo)).toStrictEqual([]);
  // Not included at all: every gate of that copy is missing.
  await Bun.write(config, before.replace(', ".oxlint/tasks.toml"', ""));
  const missing = await refusalsBeforeTasks(repo);
  expect(missing).toContain(
    "lint:ts: mise.toml does not include .oxlint/tasks.toml",
  );
});

// When this fails, Bun reads the option through extends: move it to house.oxlintrc.json and drop the flag of lint:ts.
test("Bun still ignores reportUnusedDisableDirectives in a file that is reached through extends", async () => {
  const repo = await mkdtemp(join(scratch, "extends-"));
  await Bun.write(
    join(repo, "shared.json"),
    '{ "options": { "reportUnusedDisableDirectives": "error" } }',
  );
  await Bun.write(
    join(repo, ".oxlintrc.json"),
    '{ "extends": ["./shared.json"] }',
  );
  await Bun.write(
    join(repo, "a.ts"),
    `// ${SUPPRESS} no-debugger\nexport const n = 1;\n`,
  );
  expect((await run(repo, process.execPath, "lint", "a.ts")).code).toBe(0);
});
