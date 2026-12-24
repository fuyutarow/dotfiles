import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { protectedReason } from "#src/lib/protected.ts";
import type { Candidate } from "#src/model.ts";
import type { Context, Target } from "#src/targets/index.ts";
import {
  deleteTree,
  keepTreeCandidate,
  treeCandidate,
} from "#src/targets/tree.ts";
import { BUILD_NAMES, discoverBuilds } from "#src/targets/build-discovery.ts";

// Each build directory is sized by a bounded walk: a huge node_modules is a lower-bound
// estimate instead of the whole stage budget, and fast-first acting frees the small ones first.
const BUILD_SCAN_MAX_ENTRIES = 20_000;
const protection = (path: string, ctx: Context) =>
  protectedReason(path, {
    home: process.env["HOME"] ?? homedir(),
    procDir: ctx.procDir,
    repoRoots: [...ctx.config.repo_roots, ...ctx.config.repos],
    protectedPaths: ctx.config.protected ?? [],
    ignoreUnreadableProcs: ctx.config.ignore_unreadable_procs,
    processes: ctx.liveness,
  });
export const createBuildsTarget = (
  root: () => string = () =>
    process.env["KONDO_DIR"] ?? process.env["HOME"] ?? homedir(),
  discover: (
    root: string,
    ctx: Context,
  ) => string[] | Promise<string[]> = discoverBuilds,
  options: {
    includeOwned?: boolean;
    protection?: (
      path: string,
      ctx: Context,
    ) => string | null | Promise<string | null>;
    tree?: typeof treeCandidate;
    stat?: (
      path: string,
    ) => Promise<{ dev: number; isDirectory: () => boolean }>;
  } = {},
) => {
  const protect = options.protection ?? protection;
  const tree = options.tree ?? treeCandidate;
  const inspect = options.stat ?? stat;
  const completedPayloads = new WeakMap<Context, number>();
  return {
    name: "builds",
    tier: "blind",
    incremental: true,
    resumeCandidates: true,
    fastFirst: true,
    available: () => ({ available: true, skip_reason: null }),
    plan: async (ctx: Context) => {
      const rows: Candidate[] = [];
      const device = (await stat(root())).dev;
      for (const path of (await discover(root(), ctx)).toSorted()) {
        // Persisted discovery is a hint: moved, removed or symlinked paths are not candidates.
        const present = await Result.tryPromise({
          try: async () => {
            const current = await lstat(path);
            return (
              current.isDirectory() &&
              current.dev === device &&
              (await realpath(path)) === path
            );
          },
          catch: fileFailure(path),
        });
        // A path that cannot be inspected is not offered for deletion; say so unless it is just gone.
        if (present.isErr() && present.error._tag === "FileUnusable")
          ctx.log(`build outputs skipped ${path}: ${present.error.message}`);
        if (present.isErr() || !present.value) continue;
        const reason = await protect(path, ctx);
        if (
          options.includeOwned !== true &&
          (reason === "Rust target directory is never removed" ||
            reason === "owned by clean target")
        )
          continue;
        if (reason !== null)
          rows.push({
            ...(await keepTreeCandidate(
              path,
              `protected: ${reason}`,
              ctx,
              false,
            )),
            verdict:
              reason === "process paths are unknown"
                ? ("ASK" as const)
                : ("KEEP" as const),
            reason: `protected: ${reason}`,
            action: { kind: "delete" as const, argv: [] },
          });
        else
          rows.push(
            await tree(
              path,
              "regenerable build output (kondo --all parity)",
              ctx,
              ctx.mode === "run" ? 0 : BUILD_SCAN_MAX_ENTRIES,
            ),
          );
      }
      return rows;
    },
    recheck: async (candidate, ctx) => {
      const path = candidate.path;
      if (path === null || !BUILD_NAMES.has(basename(path))) return null;
      const rootStat = await Result.tryPromise({
        try: () => inspect(root()),
        catch: fileFailure(root()),
      });
      const pathStat = await Result.tryPromise({
        try: () => inspect(path),
        catch: fileFailure(path),
      });
      // Whatever cannot be inspected now drops out, so it is not deleted.
      if (
        rootStat.isErr() ||
        pathStat.isErr() ||
        !pathStat.value.isDirectory() ||
        pathStat.value.dev !== rootStat.value.dev
      )
        return null;
      const reason = await protect(path, ctx);
      if (reason !== null)
        return {
          ...candidate,
          verdict: reason === "process paths are unknown" ? "ASK" : "KEEP",
          reason: `protected: ${reason}`,
          action: { kind: "delete", argv: [] },
        };
      return tree(
        path,
        "regenerable build output (kondo --all parity)",
        ctx,
        ctx.mode === "run" ? 0 : BUILD_SCAN_MAX_ENTRIES,
      );
    },
    act: async (candidate, ctx) => {
      const result = await deleteTree(candidate, ctx);
      const completed = (completedPayloads.get(ctx) ?? 0) + 1;
      completedPayloads.set(ctx, completed);
      if ((await ctx.yieldForegroundLock?.(completed)) === true)
        ctx.log(
          `builds yielded after ${completed} payload actions for a foreground capacity waiter`,
        );
      return result;
    },
  } satisfies Target;
};
export const builds = createBuildsTarget();
