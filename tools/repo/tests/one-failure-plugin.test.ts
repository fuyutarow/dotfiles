import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

// Inside the checkout: the configuration's paths start at the repository's root.
const place = await mkdtemp(`${REPO_ROOT}/tools/repo/tests/fixtures/tmp-`);
afterAll(() => rm(place, { recursive: true, force: true }));

const HEAD = `import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
class Denied extends TaggedError("Denied")<{ message: string }> {}
class Deeper extends Denied {}
class Plain extends Error {}
`;

async function findings(
  name: string,
  body: string,
  rule = "no-untagged-failure",
): Promise<number> {
  const file = join(place, `${name}.ts`);
  await Bun.write(file, `${HEAD}${body}\n`);
  const config = join(place, `${name}.json`);
  await Bun.write(
    config,
    JSON.stringify({
      extends: [join(REPO_ROOT, ".oxlintrc.json")],
      rules: { [`one-failure/${rule}`]: "error" },
    }),
  );
  const run =
    await $`${process.execPath} lint --no-ignore --disable-nested-config --config ${config} --format=unix ${file}`
      .cwd(REPO_ROOT)
      .nothrow()
      .quiet();
  return run.stdout.toString().split(`one-failure(${rule})`).length - 1;
}

test.each([
  ["text", 'export const r = Result.err("denied");'],
  ["object", 'export const r = Result.err({ why: "denied" });'],
  ["built-in", 'export const r = Result.err(new Error("denied"));'],
  ["untagged-class", 'export const r = Result.err(new Plain("denied"));'],
  ["type", "export type R = Result<number, string>;"],
])("%s is refused as a failure", async (name, body) => {
  expect(await findings(name, body)).toBe(1);
});

test("a tagged class passes, also through another one", async () => {
  expect(
    await findings(
      "tagged",
      `export const a = Result.err(new Denied({ message: "no" }));
export const b = Result.err(new Deeper({ message: "no" }));
export type R = Result<number, Denied>;`,
    ),
  ).toBe(0);
});

test.each([
  [
    "raw-catch",
    "export const r = Result.try({ try: () => 1, catch: (e: unknown) => e });",
  ],
  [
    "text-catch",
    "export const r = Result.tryPromise({ try: async () => 1, catch: String });",
  ],
])("%s is refused as a catch", async (name, body) => {
  expect(await findings(name, body, "no-raw-catch")).toBe(1);
});
