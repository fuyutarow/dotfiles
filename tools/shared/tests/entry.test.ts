import { expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT } from "#src/repo-root.ts";
import { run } from "#src/program.ts";

const SRC = join(REPO_ROOT, "tools/shared/src");
/** Runs `entry` around `body` in a process of its own: its exit code and how what it said begins. */
async function ending(body: string): Promise<[number | null, string]> {
  const code = `import { entry } from "${SRC}/entry.ts"; import { Result } from "${SRC}/result.ts"; await entry(async () => { ${body} }); Result;`;
  return (
    await run([process.execPath, "-e", code], { timeoutMs: 20_000 })
  ).match({
    ok: ({ stderr }): [number | null, string] => [0, stderr.slice(0, 13)],
    err: (error) =>
      error._tag === "ProgramFailed"
        ? [error.exitCode, error.stderr.slice(0, 13)]
        : [null, error.message],
  });
}

test.each([
  ["", 0, ""],
  ["return 1;", 1, ""],
  ["return Result.ok(3);", 3, ""],
  ["return Result.ok();", 0, ""],
  [`return Result.err(new Error("no such box"));`, 2, "FATAL: no suc"],
  [`await Bun.file("/no/such/file").text();`, 2, "FATAL: ENOENT"],
])("a command that ends with %p exits %p", async (body, code, said) => {
  expect(await ending(body)).toStrictEqual([code, said]);
});
