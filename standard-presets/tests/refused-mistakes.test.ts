// What every repository refuses before a push, as a list: a new repository that names the shared tasks, with one mistake at a time.
// Each case names the words that show it was refused for that mistake; the untouched repository passes.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { append, consumers } from "#tests/consumers.ts";

setDefaultTimeout(120_000);
const { scratch, typescript, run, refusals, remove } =
  await consumers("refused-mistakes");
afterAll(remove);

/** A new repository that keeps requests of agents and records as they were sent. */
async function repository(): Promise<string> {
  const repo = await typescript();
  const files: Record<string, string> = {
    // Requests that agents keep are left as they were sent; what else is left out joins that.
    ".agents/tickets/a.md": "#  Sent\n\n\n\n*  so\n",
    "records/a.md": "#  Kept\n\n\n\n*  so\n",
    "bunfig.toml": '[fmt]\nignorePatterns = ["records", "*.json", "*.jsonc"]\n',
  };
  for (const [name, content] of Object.entries(files))
    await Bun.write(join(repo, name), content);
  return repo;
}
const gate = (repo: string) =>
  run(repo, "mise", "run", "--continue-on-error", "push:check");

test("the untouched repository passes, and runs every gate as it is shared", async () => {
  const repo = await repository();
  const passed = await gate(repo);
  expect(passed.text).not.toContain("ERROR");
  expect(passed.code).toBe(0);
  expect(await refusals(repo)).toStrictEqual([]);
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
])("%s is refused", async (_what, path, more, said) => {
  const repo = await repository();
  await append(join(repo, path), more);
  const refused = await gate(repo);
  expect(refused.code).not.toBe(0);
  expect(refused.text).toContain(said);
});

test.concurrent.each(["src/unused.ts", "tools/unused.ts"])(
  "a file that nothing reaches is refused: %s",
  async (path) => {
    const repo = await repository();
    await Bun.write(join(repo, path), "export const unused = 1;\n");
    const refused = await gate(repo);
    expect(refused.code).not.toBe(0);
    expect(refused.text).toContain(path);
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
  await append(config, '"lint:ts" = "true"\n');
  const [found, ...others] = await refusals(repo);
  expect(found).toContain("lint:ts: mise.toml replaces the task of the shared");
  expect(others).toHaveLength(0);
  await append(config, "# replaces lint:ts -- \n");
  expect(await refusals(repo)).toHaveLength(1);
  await append(config, "# replaces lint:ts -- another linter does it\n");
  expect(await refusals(repo)).toStrictEqual([]);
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
