// Did anything ccc indexes change between two commits? The freshness gate's watermark records a
// git HEAD, and in a repo where ten agents commit every minute or two HEAD moves constantly —
// mostly through append-only records the index excludes. A HEAD mismatch alone therefore said
// "stale" about indexes that a re-index would reproduce byte for byte (2026-09-25 evaluation:
// NO_INDEX, then `index` failing twice on "HEAD moved", three minutes to one search).
//
// The question is answered by ccc's own matcher, run under ccc's own interpreter (ccc_scope.py),
// never by a reimplementation of its globs. Any failure to answer returns null, which callers
// treat as "in scope" — the old, conservative verdict.

import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readonlyCommand } from "@dotfiles/shared/src/readonly-command.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { cccBackend } from "#src/ccc-entry.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";

// The owned public entry may be a Bun wrapper; its preserved backend is the uv-tool script whose
// shebang names the interpreter that can import cocoindex_code.
export async function cccPython(ccc: string): Promise<string | null> {
  const read = await Result.tryPromise({
    try: async () =>
      (await readFile(await realpath(await cccBackend(ccc)), "utf8")).split(
        "\n",
        1,
      )[0] ?? "",
    catch: fileFailure(ccc),
  });
  // null is "the scope is unknown", never "nothing is in scope": right for an absent and an unusable ccc alike.
  if (read.isErr()) return null;
  const interpreter = read.value.startsWith("#!/")
    ? read.value.slice(2).trim()
    : "";
  // Only a Python interpreter can import cocoindex_code; anything else (a test double, a
  // wrapper script) cannot answer, and running ccc_scope.py under it would be meaningless.
  return /\/python[0-9.]*$/u.test(interpreter) ? interpreter : null;
}

async function capture(
  cmd: string[],
  cwd: string,
  stdin?: string,
): Promise<string | null> {
  const invocation =
    cmd[0] === "git" ? readonlyCommand(cmd, cwd) : { cmd, env: process.env };
  const child = Bun.spawn({
    cmd: invocation.cmd,
    env: invocation.env,
    cwd,
    stdin: stdin === undefined ? "ignore" : new Response(stdin),
    stdout: "pipe",
    stderr: "ignore",
    signal: AbortSignal.timeout(30_000),
  });
  const [out, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return code === 0 ? out : null;
}

export type ScopeDrift = { changed: number; inScope: string[] };

// ccc_scope.py prints the in-scope subset as a JSON array of paths.
const InScopeSchema = z.array(z.string());

// null = could not decide (treat as stale). Otherwise the changed paths and the subset ccc
// would index; an empty `inScope` means a re-index at `to` reproduces the index built at `from`.
export async function inScopeChanges(
  project: string,
  ccc: string,
  from: string,
  to: string,
): Promise<ScopeDrift | null> {
  const diff = await capture(
    [
      "git",
      "--no-optional-locks",
      "-C",
      project,
      "diff",
      "--name-only",
      "-z",
      from,
      to,
    ],
    project,
  );
  if (diff === null) return null;
  const changed = diff.split("\0").filter((p) => p !== "");
  if (changed.length === 0) return { changed: 0, inScope: [] };
  const python = await cccPython(ccc);
  if (python === null) return null;
  const out = await capture(
    [python, join(import.meta.dir, "ccc_scope.py"), project],
    project,
    JSON.stringify(changed),
  );
  if (out === null) return null;
  const inScope = jsonOf(InScopeSchema).safeParse(out);
  return inScope.success
    ? { changed: changed.length, inScope: inScope.data }
    : null;
}
