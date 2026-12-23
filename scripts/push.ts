#!/usr/bin/env bun
// `mise run push`: the only way to the shared alpha. It puts the commits below @ on the newest alpha@origin, takes the
// pusher's own from the bottom up, applies pending tool releases, checks that very tree in a checkout of its own, and
// pushes it. Commits of others above them stay here.
// When someone came first it starts again, up to ATTEMPTS times. No option skips the check.
// Exit: 0 pushed, or nothing to push; 1 refused, the shared branch untouched; 2 usage.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { cli } from "cleye";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { commitId, isOwnWorkspace, jj, WRITER, writerId } from "#root/jj.ts";
import { applyToolChangesets } from "#root/land-changesets.ts";
import { lintToolChangesets } from "#root/lint-tool-changesets.ts";

const ATTEMPTS = 3;
const REMOTE = "alpha@origin";

/** Commits that are not the pusher's, or whose writer is unknown, would leave with this push. */
class OthersUnpushed extends TaggedError("OthersUnpushed")<{
  message: string;
}> {}
/** The commits do not fit on the newest alpha@origin. */
class DoesNotFit extends TaggedError("DoesNotFit")<{ message: string }> {}
/** A pending changeset cannot become a release, or a version was written by hand. */
class ReleaseRefused extends TaggedError("ReleaseRefused")<{
  message: string;
}> {}
/** The tree that would leave does not pass; the checks printed why. */
class TreeRefused extends TaggedError("TreeRefused")<{ message: string }> {}
/** Someone pushed first; the caller starts again. */
class CameSecond extends TaggedError("CameSecond")<{ message: string }> {}
/** The remote refused for another reason. */
class RemoteRefused extends TaggedError("RemoteRefused")<{
  message: string;
}> {}

type Refusal =
  | OthersUnpushed
  | DoesNotFit
  | ReleaseRefused
  | TreeRefused
  | CameSecond
  | RemoteRefused;
type Check = (tree: string) => Promise<boolean>;

const say = (line: string): void => {
  process.stdout.write(`push: ${line}\n`);
};

type Unpushed = {
  id: string;
  change: string;
  writer: string;
  title: string;
};
async function commitsIn(root: string, revset: string): Promise<Unpushed[]> {
  const text = await jj(root, [
    "log",
    "--no-graph",
    "--reversed",
    "-r",
    revset,
    "-T",
    `commit_id.short() ++ "\\0" ++ change_id ++ "\\0" ++ trailers.filter(|t| t.key() == "${WRITER}").map(|t| t.value()).join(" ") ++ "\\0" ++ description.first_line() ++ "\\n"`,
  ]);
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [id = "", change = "", writer = "", title = ""] = line.split("\0");
      return { id, change, writer, title };
    });
}

/**
 * The pusher's own commits from the bottom up; refuses when one of theirs rests on another's, or none is theirs. Another's
 * is, in a workspace of one's own, a commit that another checkout also stands on; in a shared checkout, one that commit.ts
 * did not sign for this session or person.
 */
async function ownCommits(
  root: string,
  commits: Unpushed[],
  writer: string,
): Promise<Result<Unpushed[], OthersUnpushed>> {
  const elsewhere = isOwnWorkspace(root)
    ? await commitsIn(root, `${REMOTE}..@- & ::(working_copies() ~ @)`)
    : commits.filter((commit) => commit.writer !== writer);
  const foreign = new Set(elsewhere.map(({ change }) => change));
  const first = commits.findIndex(({ change }) => foreign.has(change));
  if (first === -1) return Result.ok(commits);
  const above = commits.slice(first);
  if (first > 0 && above.every(({ change }) => foreign.has(change)))
    return Result.ok(commits.slice(0, first));
  const list = above
    .filter(({ change }) => foreign.has(change))
    .map(
      ({ id, title, writer: by }) =>
        `  ${id} ${title} (${by === "" ? "writer unknown" : by})`,
    );
  return Result.err(
    new OthersUnpushed({
      message: `not yours to publish:\n${list.join("\n")}\nPut your commits below them, then push again: jj rebase -r <yours> --insert-after ${REMOTE} --insert-before ${above[0]?.id ?? ""}`,
    }),
  );
}

async function rebaseOnRemote(root: string): Promise<Result<void, DoesNotFit>> {
  const behind = await commitId(root, `${REMOTE} ~ ::@-`);
  if (behind === "") return Result.ok(undefined);
  await jj(root, ["rebase", "-b", "@", "-d", REMOTE]);
  const operation = (
    await jj(root, ["op", "log", "--no-graph", "-n", "1", "-T", "id.short()"])
  ).trim();
  const conflicts = await jj(root, [
    "log",
    "--no-graph",
    "-r",
    `conflicts() & ${REMOTE}..@`,
    "-T",
    'commit_id.short() ++ " " ++ description.first_line() ++ "\\n"',
  ]);
  if (conflicts === "") return Result.ok(undefined);
  // A conflict marker in this checkout would be live in every hook that reads it.
  await jj(root, ["op", "revert", operation]);
  return Result.err(
    new DoesNotFit({
      message: `conflicts with ${REMOTE}, so the rebase was taken back:\n${conflicts}Resolve it in a workspace: jj rebase -b @ -d ${REMOTE}`,
    }),
  );
}

/** Applies pending releases to the files of the checkout `tree`; returns what it released, for a commit of its own. */
async function release(
  tree: string,
): Promise<Result<string[], ReleaseRefused>> {
  const problems = await lintToolChangesets(tree);
  if (problems === undefined || problems.length > 0)
    return Result.err(
      new ReleaseRefused({
        message: problems?.join("\n") ?? "cannot compare the tools with alpha",
      }),
    );
  const applied = await applyToolChangesets(tree);
  if (applied.isErr())
    return Result.err(new ReleaseRefused({ message: applied.error.message }));
  return Result.ok(
    applied.value.releases.map(({ tool, version }) => `${tool} ${version}`),
  );
}

async function publish(
  root: string,
  target: string,
): Promise<Result<void, CameSecond | RemoteRefused>> {
  const before = await commitId(root, REMOTE);
  await jj(root, ["bookmark", "set", "alpha", "-r", target]);
  const pushed = await $`jj git push --remote origin --bookmark alpha`
    .cwd(root)
    .nothrow()
    .quiet();
  await $`jj git fetch --remote origin`.cwd(root).nothrow().quiet();
  // The remote decides: a colocated checkout can fail to refresh after the push went through.
  const now = await commitId(root, REMOTE);
  if (now === target) return Result.ok(undefined);
  await jj(root, [
    "bookmark",
    "set",
    "alpha",
    "-r",
    REMOTE,
    "--allow-backwards",
  ]);
  if (now !== before)
    return Result.err(
      new CameSecond({ message: `${REMOTE} moved to ${now.slice(0, 12)}` }),
    );
  return Result.err(
    new RemoteRefused({ message: pushed.stderr.toString().trim() }),
  );
}

async function attempt(
  root: string,
  check: Check,
  writer: string,
): Promise<Result<string | undefined, Refusal>> {
  await jj(root, ["git", "fetch", "--remote", "origin"]);
  const commits = await commitsIn(root, `${REMOTE}..@-`);
  if (commits.length === 0) return Result.ok(undefined);
  const own = await ownCommits(root, commits, writer);
  if (own.isErr()) return Result.err(own.error);
  const top = own.value.at(-1)?.change ?? "@-";
  const fits = await rebaseOnRemote(root);
  if (fits.isErr()) return Result.err(fits.error);
  for (const { title } of own.value) say(title);
  if (own.value.length < commits.length)
    say(`${commits.length - own.value.length} commit(s) of others stay here`);
  const scratch = await mkdtemp(join(tmpdir(), "push-"));
  const tree = join(scratch, "tree");
  const name = `push-${crypto.randomUUID().slice(0, 8)}`;
  await using _tree = {
    [Symbol.asyncDispose]: async () => {
      await $`jj workspace forget ${name}`.cwd(root).nothrow().quiet();
      await rm(scratch, { recursive: true, force: true });
    },
  };
  await jj(root, ["workspace", "add", "--name", name, "-r", top, tree]);
  const released = await release(tree);
  if (released.isErr()) return Result.err(released.error);
  if (!(await check(tree)))
    return Result.err(
      new TreeRefused({ message: "the checks refused this tree" }),
    );
  if (released.value.length > 0) {
    const title = `Release ${released.value.join(", ")}`;
    say(title);
    await jj(tree, ["describe", "-m", title]);
  }
  const target = await commitId(tree, released.value.length > 0 ? "@" : "@-");
  const published = await publish(root, target);
  if (published.isErr()) {
    // The release belongs to a push that did not happen; the next attempt makes its own.
    if (released.value.length > 0) await jj(tree, ["abandon", target]);
    return Result.err(published.error);
  }
  // What stays here now rests on what was published.
  if (released.value.length > 0)
    await jj(root, ["rebase", "-b", "@", "-d", REMOTE]);
  return Result.ok(target);
}

/** Publishes the commits below @ of the checkout at `root`; returns the commit now on alpha, if any was new. */
export async function push(
  root: string,
  check: Check,
  writer = writerId(),
): Promise<Result<string | undefined, Refusal>> {
  for (let left = ATTEMPTS; ; left -= 1) {
    const result = await attempt(root, check, writer);
    if (result.isOk() || result.error._tag !== "CameSecond" || left <= 1)
      return result;
    say(`${result.error.message}; again on top of it`);
  }
}

/** The declared checks, in a checkout that holds nothing but the tree that leaves. */
async function declaredChecks(tree: string): Promise<boolean> {
  await $`mise trust --quiet`.cwd(tree).quiet();
  await $`mise exec -- bun install --frozen-lockfile`.cwd(tree).quiet();
  const run = await $`mise run push:check`.cwd(tree).nothrow();
  return run.exitCode === 0;
}

if (import.meta.main) {
  cli({
    name: "push",
    strictFlags: true,
    parameters: [],
    help: {
      description:
        "Check this workspace's commits on top of the newest alpha and publish them. Uncommitted files stay here.",
    },
  });
  const root = (await jj(process.cwd(), ["root"])).trim();
  const result = await push(root, declaredChecks);
  if (result.isErr()) {
    process.stderr.write(
      `push: ${result.error._tag}: ${result.error.message}\n`,
    );
    process.exitCode = 1;
  } else if (result.value === undefined) say("nothing to push");
  else
    say(
      `alpha is ${result.value.slice(0, 12)}. Tests did not run: mise run test`,
    );
}
