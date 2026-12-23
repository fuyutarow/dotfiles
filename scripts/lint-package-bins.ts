// `mise run lint:package-bins`: every command a package.json offers can be run. Exit: 0 all; 1 findings.
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { errorMessage, Result } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

/** Every `bin` target in the repository can be run: it exists, is executable and starts with a shebang. */
export async function packageBinProblems(root: string): Promise<string[]> {
  const problems: string[] = [];
  for await (const manifest of new Bun.Glob("**/package.json").scan({
    cwd: root,
    onlyFiles: true,
  })) {
    if (
      manifest.split("/").includes("node_modules") ||
      [".jj/", ".git/", "archives/"].some((prefix) =>
        manifest.startsWith(prefix),
      )
    )
      continue;
    const source = await Result.tryPromise({
      try: async () => readFile(join(root, manifest), "utf8"),
      catch: errorMessage,
    });
    if (source.isErr()) continue;
    const parsed = jsonOf(
      z.looseObject({
        bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
      }),
    ).safeParse(source.value);
    if (!parsed.success || parsed.data.bin === undefined) continue;
    const targets =
      typeof parsed.data.bin === "string"
        ? [parsed.data.bin]
        : Object.values(parsed.data.bin);
    for (const target of targets)
      problems.push(
        ...(await packageBinTargetProblems(root, manifest, target)),
      );
  }
  return problems;
}

async function packageBinTargetProblems(
  root: string,
  manifest: string,
  target: string,
): Promise<string[]> {
  const path = resolve(dirname(join(root, manifest)), target);
  const named = `${manifest.slice(0, -"package.json".length)}${target}`;
  const info = await Result.tryPromise({
    try: async () => stat(path),
    catch: errorMessage,
  });
  if (info.isErr()) return [`${named}: target does not exist`];
  const source = await Result.tryPromise({
    try: async () => readFile(path, "utf8"),
    catch: errorMessage,
  });
  if (source.isErr()) return [`${named}: target cannot be read`];
  const problems: string[] = [];
  if ((info.value.mode & 0o111) === 0)
    problems.push(`${named}: target is not executable`);
  if (!source.value.startsWith("#!"))
    problems.push(`${named}: target has no shebang`);
  return problems;
}

if (import.meta.main) {
  const problems = await packageBinProblems(REPO_ROOT);
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
