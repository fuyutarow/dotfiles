import { failedAs, type RrFailure } from "#src/failures.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { requireExecutable, runChildCaptured } from "#src/child.ts";

export class GitHeadUnread extends TaggedError("GitHeadUnread")<{
  message: string;
  cause?: unknown;
}> {}

// null means "no usable HEAD" (not a git repo, or an unborn branch with zero commits) -- a real,
// if rare, project state, not an error condition.
//
// An earlier version of this gate treated a null HEAD as unverifiable and warned-and-proceeded on
// the SEARCH side: it printed a warning to stderr and then fell through to ccc search anyway, so
// the served answer still came out as `RESULT: PASS` on stdout with exit 0 -- byte-for-byte
// indistinguishable, to any caller reading only stdout+exit code, from a genuinely verified
// answer. Reproduced live: a non-git ccc project was indexed once, its indexed file was then
// rewritten without reindexing, and the stale content still came back as PASS. The tension that
// motivated that design was real -- refusing outright would break every non-git or
// pre-first-commit ccc project, forever, since a HEAD-based watermark can never be written for a
// project that structurally has no HEAD -- but "serve unverified results with a warning" was the
// wrong resolution to it.
//
// The actual resolution: null is not unverifiable, it is a DIFFERENT value HEAD can take, and it
// is `index` -- not the read side -- who can observe and record it, at the moment it runs. `index`
// writes `head: null` into the watermark only after it has observed its own `ccc index` child
// process actually exit 0 (see runIndexWrapper); the read side then compares `watermark.head` to
// `currentHead` exactly as it always has, with no special case, because `null === null` already
// means "still no git, nothing changed" and any other combination already means "drift,
// re-index". A pre-existing project that has never run `index` under this scheme -- which, on day
// one, is every project on the machine -- has no watermark at all yet, and gets the same answer
// any unindexed project gets: NO_INDEX (exit 3), never a silent pass. One `repo-retrieve index`
// closes that gap permanently, including for a project that never has and never will have a git
// HEAD.
export async function gitHead(
  project: string,
): Promise<Result<string | null, RrFailure>> {
  const git = requireExecutable("git");
  if (git.isErr()) return Result.err(git.error);
  const child = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        [git.value, "--no-optional-locks", "-C", project, "rev-parse", "HEAD"],
        10_000,
        false,
      ),
    catch: failedAs(GitHeadUnread),
  });
  return child.map((result) =>
    result.exitCode === 0 ? result.stdout.trim() : null,
  );
}
