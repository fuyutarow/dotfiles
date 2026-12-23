// Consumers own copies of the strict compiler settings, pinned packages and oxlint config.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { decodedJson } from "@dotfiles/hooks/tests/decode.ts";
import { z } from "@dotfiles/hooks/zod.ts";

const FIXTURE = join(REPO_ROOT, "standard-presets", "typescript");
const Pkg = z.looseObject({
  dependencies: z.record(z.string(), z.string()),
  devDependencies: z.record(z.string(), z.string()),
});
const ShowConfig = z.looseObject({
  extends: z.string().optional(),
  compilerOptions: z.record(z.string(), z.unknown()).optional(),
});
const read = (path: string): Promise<string> => readFile(path, "utf8");

async function run(cmd: string[], cwd = REPO_ROOT) {
  const proc = Bun.spawn(cmd, {
    cwd,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** dotfiles' version of exactly the packages the fixture pins (a package dotfiles lacks reads undefined). */
const houseVersions = (
  fixture: Record<string, string>,
  house: Record<string, string>,
): Record<string, string | undefined> =>
  Object.fromEntries(Object.keys(fixture).map((name) => [name, house[name]]));

/** The compilerOptions delivered by the preset, including its JSONC comments. */
async function effective(path: string): Promise<Record<string, unknown>> {
  const config = await read(path);
  const parsed = decodedJson(
    ShowConfig,
    JSON.stringify(Bun.JSONC.parse(config)),
  );
  const inherited =
    parsed.extends === undefined
      ? {}
      : await effective(resolve(dirname(path), parsed.extends));
  return { ...inherited, ...parsed.compilerOptions };
}

describe("consumer-repo fixture", () => {
  test("every pinned package has exactly the dotfiles version", async () => {
    const [oursText, theirsText] = await Promise.all([
      read(join(REPO_ROOT, "package.json")),
      read(join(FIXTURE, "package.json")),
    ]);
    const ours = decodedJson(Pkg, oursText);
    const theirs = decodedJson(Pkg, theirsText);
    expect(houseVersions(theirs.dependencies, ours.dependencies)).toEqual(
      theirs.dependencies,
    );
    expect(houseVersions(theirs.devDependencies, ours.devDependencies)).toEqual(
      theirs.devDependencies,
    );
  });

  test("tsconfig applies the same compilerOptions as dotfiles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "consumer-tsconfig-"));
    const applied = await run([
      "bun",
      join(REPO_ROOT, "standard-presets", "src", "cli.ts"),
      "apply",
      "typescript",
      "--to",
      dir,
    ]);
    expect(applied.exitCode).toBe(0);
    await symlink(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
    await writeFile(join(dir, "x.ts"), "export const x = 1;\n");
    // `paths` names this repository's own packages; everything else is the shared level.
    const { paths: _paths, ...ours } = await effective(
      join(REPO_ROOT, "tsconfig.json"),
    );
    expect(await effective(join(dir, "tsconfig.json"))).toEqual(ours);
    const checked = await run(["bun", "check"], dir);
    expect(checked.exitCode, checked.stdout + checked.stderr).toBe(0);
  });

  test("the oxlint preset supplies exact config and plugin copies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "consumer-oxlint-"));
    const result = await run([
      process.execPath,
      join(REPO_ROOT, "standard-presets/src/cli.ts"),
      "apply",
      "typescript",
      "--to",
      dir,
    ]);
    expect(result.exitCode).toBe(0);
    expect(await read(join(dir, ".oxlint/house-plugin.js"))).toBe(
      await read(join(FIXTURE, "house-plugin.js")),
    );
  });
});

describe("consumer-repo zod.ts", () => {
  test("decodes JSON exactly like dotfiles' agents/hooks/zod.ts", async () => {
    const theirs = await import("@dotfiles/standard-presets/typescript/zod.ts");
    const ours = await import("@dotfiles/hooks/zod.ts");
    for (const text of ['{"a":1}', "[1,2]", "{", "", "null"]) {
      const a = theirs.jsonOf(theirs.z.unknown()).safeParse(text);
      const b = ours.jsonOf(ours.z.unknown()).safeParse(text);
      expect([text, a.success, a.data]).toEqual([text, b.success, b.data]);
    }
    const bad = theirs.jsonOf(theirs.z.number()).safeParse("{");
    expect(bad.success ? "" : (bad.error.issues[0]?.code ?? "")).toBe(
      "invalid_format",
    );
  });
});
