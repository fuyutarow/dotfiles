// The house's own rules as another repository gets them: the two copied files alone, the pinned ESLint rules, and `bun lint`.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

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
    ],
    good: [
      `${RESULT}import { Lost } from "better-result";\nexport const f = () => Result.err(new Lost());\n`,
      `${RESULT}export const f = () => Result.err({ _tag: "Lost", id: 1 });\n`,
      `${RESULT}export const f = () => Result.err({ kind: "lost" as const });\n`,
      `${RESULT}export type F = Result<number, { kind: "lost" }>;\n`,
      'export const f = (r: { err: (s: string) => void }) => { r.err("told"); };\n',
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

const files = Object.entries(CASES).flatMap(([rule, { bad, good }]) =>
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

test("a test may unwrap", () => {
  expect(reported("no-unwrap", inTest)).toBe(0);
});
