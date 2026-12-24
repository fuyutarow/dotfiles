// Consumer: owner/agent. deps prunes obsolete bin links owned by this checkout.
// Zero-install, no argv boundary: safe after restoring deps on a fresh host.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  lstat,
  readdir,
  readlink,
  realpath,
  stat,
  unlink,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { entry } from "@dotfiles/shared/src/entry.ts";
import {
  fileFailure,
  type FileFailure,
  type FileUnusable,
} from "@dotfiles/shared/src/files.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

/** What package.json declares cannot be told, so nothing is called obsolete. */
class BinsUndeclared extends TaggedError("BinsUndeclared")<{
  message: string;
}> {}

/** Null when nothing is there. */
async function info(
  path: string,
  follow = false,
): Promise<Result<Stats | null, FileUnusable>> {
  const result = await Result.tryPromise({
    try: () => (follow ? stat(path) : lstat(path)),
    catch: fileFailure(path),
  });
  if (result.isOk()) return Result.ok(result.value);
  return result.error._tag === "FileAbsent"
    ? Result.ok(null)
    : Result.err(result.error);
}

// Resolve symlinked ancestors even when the final bin target has already been deleted.
async function targetPath(
  path: string,
  depth = 0,
): Promise<Result<string | undefined, FileUnusable>> {
  if (depth > 40) return Result.ok(undefined);
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const parts = relative(root, absolute).split(sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const found = await info(current);
    if (found.isErr()) return Result.err(found.error);
    if (found.value?.isSymbolicLink() === true)
      return targetPath(
        resolve(
          dirname(current),
          await readlink(current),
          ...parts.slice(index + 1),
        ),
        depth + 1,
      );
  }
  return Result.ok(absolute);
}

type Bin = { name: string; path: string; dangling: boolean };

async function ownedRepoBins(
  root: string,
  binDir: string,
): Promise<Result<Bin[], FileUnusable>> {
  const dir = await info(binDir);
  if (dir.isErr()) return Result.err(dir.error);
  if (dir.value === null) return Result.ok([]);
  const repo = await realpath(root);
  const owned: Bin[] = [];
  for (const name of await readdir(binDir)) {
    const path = join(binDir, name);
    const link = await info(path);
    if (link.isErr()) return Result.err(link.error);
    if (link.value?.isSymbolicLink() !== true) continue;
    const end = await targetPath(path);
    if (end.isErr()) return Result.err(end.error);
    const target = end.value;
    if (
      target === undefined ||
      (target !== repo && !target.startsWith(`${repo}${sep}`))
    )
      continue;
    const live = await info(path, true);
    if (live.isErr()) return Result.err(live.error);
    owned.push({ name, path, dangling: live.value === null });
  }
  return Result.ok(owned);
}

export async function danglingRepoBins(
  root: string,
  binDir: string,
): Promise<Result<string[], FileUnusable>> {
  return (await ownedRepoBins(root, binDir)).map((owned) =>
    owned
      .filter((bin) => bin.dangling)
      .map((bin) => bin.path)
      .toSorted(),
  );
}

async function readDeclaredBins(
  root: string,
): Promise<Result<Set<string>, FileFailure | BinsUndeclared>> {
  const manifest = join(root, "package.json");
  const result = await Result.tryPromise({
    try: () => Bun.file(manifest).text(),
    catch: fileFailure(manifest),
  });
  if (result.isErr()) return Result.err(result.error);
  const parsed = jsonOf(
    z.looseObject({
      bin: z.record(z.string(), z.string()),
    }),
  ).safeParse(result.value);
  if (!parsed.success)
    return Result.err(
      new BinsUndeclared({
        message: `invalid package.json bin declaration: ${parsed.error.message}`,
      }),
    );
  return Result.ok(new Set(Object.keys(parsed.data.bin)));
}

export async function pruneRepoBins(
  root: string,
  binDir: string,
): Promise<Result<string[], FileFailure | BinsUndeclared>> {
  const declared = await readDeclaredBins(root);
  if (declared.isErr()) return Result.err(declared.error);
  const owned = await ownedRepoBins(root, binDir);
  if (owned.isErr()) return Result.err(owned.error);
  const removed = owned.value
    .filter((bin) => bin.dangling || !declared.value.has(bin.name))
    .map((bin) => bin.path)
    .toSorted();
  for (const path of removed) {
    await unlink(path);
    process.stdout.write(`[deps] removed obsolete repo bin: ${path}\n`);
  }
  return Result.ok(removed);
}

if (import.meta.main)
  await entry(async () =>
    (
      await pruneRepoBins(
        REPO_ROOT,
        join(
          process.env["BUN_INSTALL"] ??
            join(process.env["HOME"] ?? homedir(), ".bun"),
          "bin",
        ),
      )
    ).map(() => 0),
  );
