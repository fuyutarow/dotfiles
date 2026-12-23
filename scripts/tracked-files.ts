// The files jj records under some globs. jj is the record here: a jj workspace has no Git index, and a colocated one can lag.
import { $ } from "bun";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

/** jj could not list the files, or no file matched where at least one must. */
export class NothingListed extends TaggedError("NothingListed")<{
  message: string;
}> {}

export async function trackedFiles(options: {
  pathspecs: string[];
  expectNonEmpty: boolean;
  root: string;
}): Promise<Result<string[], NothingListed>> {
  const listed = await $`jj file list -T ${'path ++ "\\0"'}`
    .cwd(options.root)
    .quiet()
    .nothrow();
  if (listed.exitCode !== 0)
    return Result.err(
      new NothingListed({
        message: `could not list tracked files: ${listed.stderr.toString().trim()}`,
      }),
    );
  const globs = options.pathspecs.map((pattern) => new Bun.Glob(pattern));
  const files = listed.stdout
    .toString()
    .split("\0")
    .filter((path) => path !== "" && globs.some((glob) => glob.match(path)));
  return options.expectNonEmpty && files.length === 0
    ? Result.err(
        new NothingListed({
          message: `no tracked file matches ${options.pathspecs.join(" ")}`,
        }),
      )
    : Result.ok(files);
}
