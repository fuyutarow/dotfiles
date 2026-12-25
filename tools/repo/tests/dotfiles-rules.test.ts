// The prohibitions of this repository alone, through its own configuration: every bad case is reported once, no good one is.
import { afterAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { $ } from "bun";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import plugin from "#root/lint/dotfiles-plugin.ts";

// The configuration with what it names, outside the checkout: a type check that runs meanwhile must not meet the bad cases.
const place = await mkdtemp(join(tmpdir(), "dotfiles-rules-"));
afterAll(() => rm(place, { recursive: true, force: true }));
await Promise.all([
  cp(join(REPO_ROOT, ".oxlintrc.json"), join(place, ".oxlintrc.json")),
  ...["house.oxlintrc.json", "house-plugin.js"].map((name) =>
    cp(
      join(REPO_ROOT, "standard-presets/typescript", name),
      join(place, "standard-presets/typescript", name),
    ),
  ),
  cp(
    join(REPO_ROOT, "node_modules/oxlint-plugin-eslint"),
    join(place, "node_modules/oxlint-plugin-eslint"),
    { recursive: true, dereference: true },
  ),
]);
await mkdir(join(place, "tools/repo"), { recursive: true });
await symlink(
  join(REPO_ROOT, "tools/repo/lint"),
  join(place, "tools/repo/lint"),
);
const cases = jsonOf(
  z.record(
    z.string(),
    z.object({ bad: z.array(z.string()), good: z.array(z.string()) }),
  ),
).safeParse(
  await Bun.file(join(import.meta.dir, "dotfiles-rules.json")).text(),
);
if (!cases.success) expect.unreachable(cases.error.message);
const files = Object.entries(cases.data).flatMap(([rule, { bad, good }]) =>
  [
    ...bad.map((text) => ({ text, hits: 1 })),
    ...good.map((text) => ({ text, hits: 0 })),
  ].map(({ text, hits }, index) => ({
    rule,
    text,
    hits,
    path: join(place, `${rule}-${index}.ts`),
  })),
);
await Promise.all(files.map(({ path, text }) => Bun.write(path, text)));
const run =
  await $`${process.execPath} lint --no-ignore --format=json ${files.map(({ path }) => path)}`
    .cwd(place)
    .nothrow()
    .quiet();
const report = jsonOf(
  z.object({
    diagnostics: z.array(z.object({ code: z.string(), filename: z.string() })),
  }),
).safeParse(run.stdout.toString());
if (!report.success) expect.unreachable(run.stdout.toString().slice(0, 500));

test.each(files.map(({ rule, hits, path }) => [rule, hits, path] as const))(
  "%s reports %i",
  (rule, hits, path) => {
    const found = report.data.diagnostics.filter(
      (one) =>
        one.code === `dotfiles(${rule})` &&
        basename(one.filename) === basename(path),
    );
    expect(found).toHaveLength(hits);
  },
);

test("every rule has its cases", () => {
  expect(Object.keys(cases.data).toSorted()).toStrictEqual(
    Object.keys(plugin.rules).toSorted(),
  );
});
