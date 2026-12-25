// The house's own rules as another repository gets them: the two copied files alone, the pinned ESLint rules, and `bun lint`.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import house from "#typescript/house-plugin.js";

const PRESET = join(REPO_ROOT, "standard-presets/typescript");
const scratch = await mkdtemp(join(tmpdir(), "house-rules-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const RESULT = 'import { Result } from "better-result";\n';
const CASES: Record<string, { bad: string[]; good: string[] }> = {
  "no-untagged-failure": {
    bad: [
      `${RESULT}export const f = () => Result.err("not found");\n`,
      `${RESULT}export const f = (id: string) => Result.err(\`no \${id}\`);\n`,
      `${RESULT}export const f = () => Result.err(new Error("not found"));\n`,
      `${RESULT}export const f = () => Result.err({ message: "not found" });\n`,
      `${RESULT}export type F = Result<number, string>;\n`,
      `${RESULT}export type F = Result<number, { kind: string }>;\n`,
      `${RESULT}export type F = Result<number, TypeError>;\n`,
      `${RESULT}export type F = Result<number, unknown>;\n`,
    ],
    good: [
      `${RESULT}import { Lost } from "better-result";\nexport const f = () => Result.err(new Lost());\n`,
      `${RESULT}export const f = () => Result.err({ _tag: "Lost", id: 1 });\n`,
      `${RESULT}export const f = () => Result.err({ kind: "lost" as const });\n`,
      `${RESULT}export type F = Result<number, { kind: "lost" }>;\n`,
      'export const f = (r: { err: (s: string) => void }) => { r.err("told"); };\n',
    ],
  },
  "path-exists": {
    bad: [
      'import { join } from "node:path";\ndeclare const REPO_ROOT: string;\nexport const p = join(REPO_ROOT, "src", "gone.ts");\n',
    ],
    good: [
      'import { join } from "node:path";\ndeclare const REPO_ROOT: string;\nexport const p = join(REPO_ROOT, "src");\nexport const q = (name: string): string => join(REPO_ROOT, "src", name);\n',
    ],
  },
  "no-raw-catch": {
    bad: [
      `${RESULT}export const f = () => Result.try({ try: () => 1, catch: String });\n`,
      `${RESULT}export const f = () => Result.try({ try: () => 1, catch: (cause: unknown) => cause });\n`,
    ],
    good: [
      `${RESULT}export const f = () => Result.try({ try: () => 1, catch: () => ({ _tag: "Lost" as const }) });\n`,
    ],
  },
  "no-hand-made-result": {
    bad: [
      "export type R = { ok: true; value: number } | { ok: false; why: string };\n",
    ],
    good: ["export type Answer = { ok: boolean };\n"],
  },
  "no-instanceof-failure": {
    bad: [
      "class Lost {}\nexport const f = (e: unknown): boolean => e instanceof Lost;\n",
    ],
    good: [
      "export const f = (e: unknown): boolean => e instanceof Error || e instanceof Map;\n",
    ],
  },
  "no-neverthrow": {
    bad: ['export { ok } from "neverthrow";\n'],
    good: ['export { Result } from "better-result";\n'],
  },
  "no-climbing-path": {
    bad: [
      'import { join } from "node:path";\nexport const p = join(import.meta.dir, "../a");\n',
      'export const u = new URL("../a", import.meta.url);\n',
    ],
    good: [
      'import { join } from "node:path";\nexport const p = join(import.meta.dir, "a..b");\n',
    ],
  },
  "no-zod-custom": {
    bad: ['import { z } from "zod";\nexport const s = z.custom<number>();\n'],
    good: ['import { z } from "zod";\nexport const s = z.number();\n'],
  },
  "no-computed-import": {
    bad: ["export const f = (name: string) => import(name);\n"],
    good: ['export const f = () => import("zod");\n'],
  },
  "no-test-module-import": {
    bad: ['import "#tests/a.test.ts";\n', 'export * from "#tests/b.e2e";\n'],
    good: ['import "#tests/support/attest.ts";\n'],
  },
  "no-expect-helper-without-assertion": {
    bad: [
      "export function expectSent(n: number): number {\n  return n;\n}\n",
      "export const expectSent = (n: number): number => n;\n",
    ],
    good: [
      'import { expect } from "bun:test";\nexport const expectSent = (n: number): void => {\n  expect(n).toBe(1);\n};\n',
      "export const expected = (n: number): number => n;\n",
    ],
  },
  "no-unwrap": {
    bad: [
      `${RESULT}export const f = (r: Result<number, never>) => r.unwrap();\n`,
      `${RESULT}export const f = (r: Result<number, never>) => r.unwrapErr();\n`,
    ],
    good: [
      `${RESULT}export const f = (r: Result<number, never>) => r.unwrapOr(0);\n`,
    ],
  },
  "no-leading-limit-word": {
    bad: [
      "export const MAX_BYTES = 1;\n",
      "export const f = (maxDepth: number): number => maxDepth;\n",
      "export type Limits = { minAgeMs: number };\n",
      "export const f = ({ depth: maxDepth }: { depth: number }): number => maxDepth;\n",
    ],
    good: [
      "export const BYTES_MAX = 1;\n",
      "export type Schema = { maxLength: number; maxBuffer: number };\n",
      "export const f = (maximum: number, minutes: number): number => maximum + minutes;\n",
      "export const f = (given: { maxTurns: number }): number => given.maxTurns;\n"
        .replace("{ maxTurns: number }", "Record<string, number>")
        .replace("given.maxTurns", "given['maxTurns'] ?? 0"),
    ],
  },
  "no-relative-import": {
    bad: [
      'import "./a.ts";\n',
      'export { a } from "../a.ts";\n',
      'export const f = () => import("./a.ts");\n',
      'export type A = import("./a.ts").A;\n',
    ],
    good: ['import "#src/a.ts";\n', 'import ".well-known";\n'],
  },
};

const Cases = jsonOf(
  z.record(
    z.string(),
    z.object({ bad: z.array(z.string()), good: z.array(z.string()) }),
  ),
);
const syntax = Cases.safeParse(
  await Bun.file(
    join(REPO_ROOT, "standard-presets/tests/house-syntax-cases.json"),
  ).text(),
);
if (!syntax.success) expect.unreachable(syntax.error.message);
const ALL = { ...syntax.data, ...CASES };

const files = Object.entries(ALL).flatMap(([rule, { bad, good }]) =>
  [
    ...bad.map((text) => ({ text, is: "bad" })),
    ...good.map((text) => ({ text, is: "good" })),
  ].map(({ text, is }, index) => ({
    rule,
    text,
    is,
    path: `src/${rule}-${index}.ts`,
  })),
);
const inTest = "src/tests/unwrap.ts";
const onDate = { bad: "src/date-global.ts", good: "src/date-local.ts" };
await Promise.all([
  ...["house.oxlintrc.json", "house-plugin.js"].map((name) =>
    cp(join(PRESET, name), join(scratch, ".oxlint", name)),
  ),
  cp(
    join(REPO_ROOT, "node_modules/oxlint-plugin-eslint"),
    join(scratch, "node_modules/oxlint-plugin-eslint"),
    { recursive: true, dereference: true },
  ),
  Bun.write(
    join(scratch, ".oxlintrc.json"),
    JSON.stringify({ extends: ["./.oxlint/house.oxlintrc.json"] }),
  ),
  Bun.write(join(scratch, inTest), CASES["no-unwrap"]?.bad[0] ?? ""),
  ...files.map(({ path, text }) => Bun.write(join(scratch, path), text)),
  Bun.write(join(scratch, onDate.bad), "export const t = Date.now();\n"),
  Bun.write(
    join(scratch, onDate.good),
    "export const f = (Date: { now: () => number }): number => Date.now();\n",
  ),
]);
const child = Bun.spawn([process.execPath, "lint", "--format=json", "src"], {
  cwd: scratch,
  stdout: "pipe",
  stderr: "pipe",
  timeout: 60_000,
});
const [out, err] = await Promise.all([
  child.stdout.text(),
  child.stderr.text(),
]);
const report = jsonOf(
  z.object({
    diagnostics: z.array(z.object({ code: z.string(), filename: z.string() })),
  }),
).safeParse(out);
if (!report.success) expect.unreachable(`${err}\n${out}`);
const reported = (rule: string, path: string): number =>
  report.data.diagnostics.filter(
    (one) => one.code === `house(${rule})` && one.filename.endsWith(path),
  ).length;

test.each(files.map(({ rule, is, path }) => [rule, is, path] as const))(
  "%s: %s %s",
  (rule, is, path) => {
    expect(reported(rule, path)).toBe(is === "bad" ? 1 : 0);
  },
);

test("every rule of the plugin has its cases and is on in the shared file", async () => {
  const names = Object.keys(house.rules).toSorted();
  expect(Object.keys(ALL).toSorted()).toStrictEqual(names);
  const shared = await Bun.file(join(PRESET, "house.oxlintrc.json")).text();
  for (const name of names)
    expect(shared).toContain(`"house/${name}": "error"`);
});

const dateHits = (path: string): number =>
  report.data.diagnostics.filter(
    (one) =>
      one.code === "eslint-js(no-restricted-globals)" &&
      one.filename.endsWith(path),
  ).length;

test("the global Date is refused, a parameter of that name is not", () => {
  expect(dateHits(onDate.bad)).toBe(1);
  expect(dateHits(onDate.good)).toBe(0);
});

test("relaxing one prohibition for a file leaves every other in force there", async () => {
  const at = join(scratch, "relaxed");
  await cp(join(scratch, ".oxlint"), join(at, ".oxlint"), { recursive: true });
  await cp(join(scratch, "node_modules"), join(at, "node_modules"), {
    recursive: true,
  });
  const both =
    "declare function g(): void;\nexport function f(): void {\n  try {\n    g();\n  } finally {\n    throw new TypeError();\n  }\n}\n";
  await Promise.all([
    Bun.write(
      join(at, ".oxlintrc.json"),
      JSON.stringify({
        extends: ["./.oxlint/house.oxlintrc.json"],
        overrides: [{ files: ["src/a.ts"], rules: { "house/no-try": "off" } }],
      }),
    ),
    Bun.write(join(at, "src/a.ts"), both),
    Bun.write(join(at, "src/b.ts"), both),
  ]);
  const lint = Bun.spawnSync(
    [process.execPath, "lint", "--format=unix", "src"],
    { cwd: at, timeout: 60_000 },
  );
  const told = lint.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const [, file = "", rule = ""] =
        /src\/(\w)\.ts:.*house\((no-try|no-throw)\)/u.exec(line) ?? [];
      return file === "" ? [] : [`${file} ${rule}`];
    });
  expect(told.toSorted()).toStrictEqual([
    "a no-throw",
    "b no-throw",
    "b no-try",
  ]);
});

test("a test may unwrap", () => {
  expect(reported("no-unwrap", inTest)).toBe(0);
});
