import { peek } from "@dotfiles/shared/src/peek.ts";
import { execAsyncBounded } from "#src/bounded.ts";
import { toolFailed } from "#src/errors.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { firstNonEmpty } from "#src/model-context.ts";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { execAsyncWithin } from "#src/bounded.ts";

/** One jj template over the working-copy commit; undefined outside a jj workspace. */
async function jjLog(cwd: string, template: string) {
  if ((await peek(stat(join(cwd, ".jj")), null)) === null) return null;
  return execAsyncWithin(
    "jj",
    "jj",
    [
      "--ignore-working-copy",
      "--no-pager",
      "--color=never",
      "-R",
      cwd,
      "log",
      "--no-graph",
      "-r",
      "@",
      "-T",
      template,
    ],
    2000,
  );
}

/** Changed lines of a jj workspace. Apart from the branch: a large change can outlast the bound. */
export async function repoChangesAsync(cwd: string) {
  const result = await jjLog(
    cwd,
    'diff.stat().total_added() ++ "\\t" ++ diff.stat().total_removed()',
  );
  return result === null
    ? Result.ok(undefined)
    : result
        .map((out) => out.split("\t").map(Number))
        .map(([add, del]) => ({ add, del }))
        .mapError((error) => toolFailed("jj", error.why));
}

/** Render-path variant: git is asynchronous and cannot hold the statusline event loop. */
export async function repoStateAsync(cwd: string): Promise<{
  branch: string | undefined;
  branchWhy: string | undefined;
  workspace?: string | undefined;
}> {
  const result = await jjLog(
    cwd,
    'working_copies.map(|w| w.name()).join(",") ++ "\\t" ++ if(bookmarks, bookmarks, "HEAD")',
  );
  if (result !== null) {
    if (result.isErr())
      return { branch: undefined, branchWhy: result.error.why };
    const [workspace, branch] = result.value.trimEnd().split("\t");
    return {
      branch: branch === "" ? undefined : branch,
      branchWhy: undefined,
      workspace: workspace === "" ? undefined : workspace,
    };
  }
  const branchResult = await execAsyncBounded(
    "git",
    "git",
    ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"],
    2000,
    { ...process.env, LC_ALL: "C" },
  );
  const notRepo =
    branchResult.isErr() &&
    branchResult.error.stderr.includes("not a git repository");
  const branch = branchResult.isOk() ? branchResult.value.trim() : undefined;
  const gitReason = branchResult.isErr()
    ? branchResult.error.stderr
        .split("\n")[0]
        ?.replace(/^fatal: /u, "")
        .slice(0, 60)
    : undefined;
  return {
    branch,
    branchWhy:
      branchResult.isErr() && !notRepo
        ? firstNonEmpty(gitReason, branchResult.error.why)
        : undefined,
  };
}
