import { accessSync } from "node:fs";
import { access, lstat, readFile } from "node:fs/promises";
import { z } from "#src/zod.ts";
import { errorMessage, Result, TaggedError } from "#src/result.ts";

/** Nothing is at the path. */
export class FileAbsent extends TaggedError("FileAbsent")<{
  path: string;
  message: string;
}> {}

/** Something is or may be at the path, and it could not be used: no permission, a full disk, a folder where a file was meant. */
export class FileUnusable extends TaggedError("FileUnusable")<{
  path: string;
  code: string;
  message: string;
}> {}

export type FileFailure = FileAbsent | FileUnusable;

const Errno = z.object({ code: z.string() });

/** The `catch` of a Result around any node:fs call on `path`: absent and unusable never look the same to the caller. */
export const fileFailure =
  (path: string) =>
  (cause: unknown): FileFailure => {
    const code = Errno.safeParse(cause).data?.code ?? "unknown";
    const message = errorMessage(cause);
    return code === "ENOENT" || code === "ENOTDIR"
      ? new FileAbsent({ path, message })
      : new FileUnusable({ path, code, message });
  };

const present = (path: string, look: Promise<unknown>): Promise<boolean> =>
  look.then(
    () => true,
    (cause: unknown) => fileFailure(path)(cause)._tag === "FileUnusable",
  );

/**
 * Whether a path leads to something; a link to nothing does not. False only when nothing is there: a path that cannot be
 * looked at may hold something, so it is not created over or skipped, and reading it gives the reason.
 */
export const exists = (path: string): Promise<boolean> =>
  present(path, access(path));

/** Whether there is an entry at the path itself, a link to nothing included; false only when there is none. */
export const entryExists = (path: string): Promise<boolean> =>
  present(path, lstat(path));

/** `exists` for a caller that cannot wait. */
export const existsNow = (path: string): boolean =>
  Result.try({
    try: () => {
      accessSync(path);
    },
    catch: fileFailure(path),
  }).match({
    ok: () => true,
    err: ({ _tag }) => _tag === "FileUnusable",
  });

/** Whether the entry at the path is itself a link. */
export const isLink = async (
  path: string,
): Promise<Result<boolean, FileUnusable>> => {
  const looked = await Result.tryPromise({
    try: async () => (await lstat(path)).isSymbolicLink(),
    catch: fileFailure(path),
  });
  return looked.isErr() && looked.error._tag === "FileUnusable"
    ? Result.err(looked.error)
    : Result.ok(looked.unwrapOr(false));
};

/** The text of the file; undefined when there is none. */
export const textIfAny = async (
  path: string,
): Promise<Result<string | undefined, FileUnusable>> => {
  const read = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  return read.isErr() && read.error._tag === "FileUnusable"
    ? Result.err(read.error)
    : Result.ok(read.unwrapOr(undefined));
};
