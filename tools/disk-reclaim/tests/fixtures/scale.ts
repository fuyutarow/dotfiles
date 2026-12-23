import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { mkdir, mkdtemp, realpath, rm, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";

/** Includes directories, payloads, and engine state, not just candidate count. */
export const SCALE_ENTRY_CAP = 100_000;
// Leave room for run roots, mount roots, receipts and output. Batches never coexist.
export const SCALE_BATCH_ENTRIES = 50_000;
const RESERVE_INODES = 524_288;
const under = (path: string, root: string): boolean =>
  path === root || path.startsWith(`${root}${sep}`);

/** The scale fixture cannot get a root on disk that is safe to fill, so no batch runs. */
export class ScaleRootRefused extends TaggedError("ScaleRootRefused")<{
  message: string;
}> {}

/** A scale batch ran and failed, or its root could not be removed afterwards. */
export class ScaleBatchFailed extends TaggedError("ScaleBatchFailed")<{
  message: string;
}> {}

async function prepareScaleRoot(
  prefix: string,
): Promise<Result<string, ScaleRootRefused>> {
  const cache = process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache");
  if (!isAbsolute(cache))
    return Result.err(
      new ScaleRootRefused({ message: "XDG_CACHE_HOME must be absolute" }),
    );
  const prepared = await Result.tryPromise({
    try: async () => {
      const parent = join(cache, "reclaim-fix-scale");
      await mkdir(parent, { recursive: true });
      const actual = await realpath(parent);
      const [workspace, filesystem] = await Promise.all([
        realpath(REPO_ROOT),
        statfs(actual, { bigint: true }),
      ]);
      return { actual, workspace, filesystem };
    },
    catch: (e: unknown) => new ScaleRootRefused({ message: errorMessage(e) }),
  });
  if (prepared.isErr()) return Result.err(prepared.error);
  const { actual, workspace, filesystem } = prepared.value;
  if (
    under(actual, workspace) ||
    ["/tmp", "/dev/shm", "/run"].some((root) => under(actual, root))
  )
    return Result.err(
      new ScaleRootRefused({
        message: `scale fixtures require disk outside the workspace: ${actual}`,
      }),
    );
  if (filesystem.type === 0x01021994n || filesystem.type === 0x858458f6n)
    return Result.err(
      new ScaleRootRefused({
        message: `scale fixtures refuse tmpfs/ramfs: ${actual}`,
      }),
    );
  if (
    filesystem.files !== 0n &&
    filesystem.ffree < BigInt(RESERVE_INODES + SCALE_ENTRY_CAP)
  )
    return Result.err(
      new ScaleRootRefused({
        message: `insufficient free inodes for a bounded scale batch: ${actual}`,
      }),
    );
  return Result.tryPromise({
    try: () => mkdtemp(join(actual, prefix)),
    catch: (e: unknown) => new ScaleRootRefused({ message: errorMessage(e) }),
  });
}

/** No TMPDIR fallback; cleanup runs after both a resolved and a rejected test body. */
export async function withScaleRoot<T>(
  prefix: string,
  run: (root: string) => Promise<T>,
): Promise<Result<T, ScaleRootRefused | ScaleBatchFailed>> {
  const prepared = await prepareScaleRoot(prefix);
  if (prepared.isErr()) return Result.err(prepared.error);
  const root = prepared.value;
  const outcome = await Result.tryPromise({
    try: () => run(root),
    catch: (e: unknown) => new ScaleBatchFailed({ message: errorMessage(e) }),
  });
  // Capturing failure as a value gives cleanup the same unconditional execution as finally.
  // Scale fixtures never lower directory modes. All data belongs to this run only.
  const cleanup = await Result.tryPromise({
    try: () => rm(root, { recursive: true, force: true }),
    catch: (e: unknown) => new ScaleBatchFailed({ message: errorMessage(e) }),
  });
  return cleanup.isErr() ? Result.err(cleanup.error) : outcome;
}
