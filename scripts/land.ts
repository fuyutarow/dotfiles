#!/usr/bin/env bun
// Consumer: whoever accepts a worker's result. Brings workspaces' changes into this checkout as one commit on alpha:
// rebase each on alpha, take its paths, apply pending tool releases, then `mise run commit --push`, which holds the checks.
// This checkout is live (hooks and links read it), so a refused commit takes the paths out again.
// Exit: 0 landed and pushed, or previewed; 1 refused, with nothing left behind; 2 usage.
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { $ } from "bun";
import { cli } from "cleye";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { applyToolChangesets } from "#root/land-changesets.ts";
import { recordLandReleaseCandidate } from "#root/lint-tool-changesets.ts";

/** The workspace has no change to land, or cannot be placed on the current alpha. */
class WorkspaceNotLandable extends TaggedError("WorkspaceNotLandable")<{
  message: string;
}> {}

/** Two changes touch one path: another workspace's, or an edit in this checkout. */
class PathsOverlap extends TaggedError("PathsOverlap")<{
  paths: string[];
  message: string;
}> {}

/** A pending changeset cannot become a tool release. */
class ReleaseRefused extends TaggedError("ReleaseRefused")<{
  message: string;
}> {}

/** The commit gate or the push refused; its own output says why. */
class CommitRefused extends TaggedError("CommitRefused")<{ message: string }> {}

/** One jj command in `cwd`; a jj that fails where it cannot refuse is a defect. */
const jj = (cwd: string, args: string[]): Promise<string> =>
  $`jj ${args}`.cwd(cwd).quiet().text();

type Change = { workspace: string; rev: string; paths: string[] };
type Plan = { root: string; changes: Change[] };

const say = (line: string): void => {
  process.stdout.write(`land: ${line}\n`);
};
const lines = (text: string): string[] =>
  text.split("\n").filter((line) => line !== "");

/** `mise run commit` reads paths as filesets; an exact file, whatever characters its name has. */
const exact = (paths: string[]): string[] =>
  paths.map((path) => `root-file:${JSON.stringify(path)}`);

function directoryOf(root: string, name: string): string {
  if (name.includes("/")) return name;
  return join(`${root}.ws`, name.startsWith("ws_") ? name : `ws_${name}`);
}

const commitId = async (cwd: string, rev: string): Promise<string> =>
  (await jj(cwd, ["log", "--no-graph", "-r", rev, "-T", "commit_id"])).trim();

/** Both names of a renamed file: `--name-only` gives the new one alone, and the old file would stay behind. */
const changedPaths = async (
  cwd: string,
  range: string[] = [],
): Promise<string[]> => [
  ...new Set(
    lines(
      await jj(cwd, [
        "diff",
        ...range,
        "-T",
        'source.path() ++ "\n" ++ target.path() ++ "\n"',
      ]),
    ),
  ),
];

async function changeOf(
  root: string,
  name: string,
): Promise<Result<Change, WorkspaceNotLandable>> {
  const refused = (message: string) =>
    Result.err(new WorkspaceNotLandable({ message: `${name}: ${message}` }));
  const directory = directoryOf(root, name);
  if (!(await Bun.file(join(directory, ".jj/repo")).exists()))
    return refused(`no workspace at ${directory}`);
  const rebased = await $`jj rebase -s ${"roots(alpha..@)"} -d alpha`
    .cwd(directory)
    .nothrow()
    .quiet();
  if (rebased.exitCode !== 0)
    return refused(`rebase failed: ${rebased.stderr.toString().trim()}`);
  const conflicts = await jj(directory, [
    "log",
    "--no-graph",
    "-r",
    "conflicts() & alpha..@",
    "-T",
    "commit_id",
  ]);
  if (conflicts !== "")
    return refused("conflicts with alpha; resolve them in the workspace");
  const rev = await commitId(directory, "@");
  const paths = await changedPaths(directory, ["--from", "alpha", "--to", "@"]);
  return paths.length === 0
    ? refused("no change against alpha")
    : Result.ok({ workspace: directory, rev, paths });
}

async function plan(
  root: string,
  names: string[],
): Promise<Result<Plan, WorkspaceNotLandable | PathsOverlap>> {
  const changes: Change[] = [];
  const taken = new Map<string, string>(
    (await changedPaths(root)).map((path) => [path, "this checkout"]),
  );
  for (const name of names) {
    const change = await changeOf(root, name);
    if (change.isErr()) return Result.err(change.error);
    const shared = change.value.paths.filter((path) => taken.has(path));
    if (shared.length > 0)
      return Result.err(
        new PathsOverlap({
          paths: shared,
          message: `${name}: also changed in ${[...new Set(shared.map((path) => taken.get(path)))].join(", ")}: ${shared.join(" ")}`,
        }),
      );
    for (const path of change.value.paths) taken.set(path, name);
    changes.push(change.value);
  }
  return Result.ok({ root, changes });
}

async function commit(
  { root, changes }: Plan,
  message: string,
): Promise<Result<void, ReleaseRefused | CommitRefused>> {
  const paths = new Set(changes.flatMap((change) => change.paths));
  for (const { rev, paths: own } of changes)
    await jj(root, ["restore", "--from", rev, "--", ...exact(own)]);
  const takeOut = async (): Promise<void> => {
    await jj(root, ["restore", "--from", "@-", "--", ...exact([...paths])]);
  };
  const date = Temporal.Now.plainDateISO().toString();
  const base = await commitId(root, "alpha");
  const candidate = await commitId(root, "@");
  // lint:tool-changesets checks this one commit against the record; a later commit must not find it.
  await using _record = {
    [Symbol.asyncDispose]: () =>
      rm(join(root, ".jj/land-release.json"), { force: true }),
  };
  await recordLandReleaseCandidate(root, base, candidate, date);
  const released = await applyToolChangesets(root, date);
  if (released.isErr()) {
    await takeOut();
    return Result.err(new ReleaseRefused({ message: released.error.message }));
  }
  for (const path of released.value.paths) paths.add(path);
  for (const { tool, version } of released.value.releases)
    say(`releases ${tool} ${version}`);
  const changed = new Set(await changedPaths(root));
  const run =
    await $`mise run commit -- -m ${message} --push -- ${[...paths].filter((path) => changed.has(path))}`
      .cwd(root)
      .nothrow();
  if (run.exitCode === 0) return Result.ok(undefined);
  // A commit that was made but not pushed stays: `mise run push` finishes it.
  const left = await changedPaths(root);
  if (left.some((path) => paths.has(path))) await takeOut();
  return Result.err(
    new CommitRefused({ message: `commit exited ${run.exitCode}` }),
  );
}

/** Lands the named workspaces of the checkout at `root`. */
export async function land(
  root: string,
  names: string[],
  message: string,
  dryRun: boolean,
): Promise<
  Result<
    void,
    WorkspaceNotLandable | PathsOverlap | ReleaseRefused | CommitRefused
  >
> {
  const planned = await plan(root, names);
  if (planned.isErr()) return Result.err(planned.error);
  for (const { workspace, paths } of planned.value.changes)
    say(`${basename(workspace)}: ${paths.length} paths`);
  if (dryRun) return Result.ok(undefined);
  const committed = await commit(planned.value, message);
  if (committed.isErr()) return Result.err(committed.error);
  for (const { workspace } of planned.value.changes)
    say(
      `remove it when done: agx ws rm ${basename(workspace).replace(/^ws_/u, "")}`,
    );
  return Result.ok(undefined);
}

async function main(): Promise<number> {
  const parsed = cli({
    name: "land",
    strictFlags: true,
    parameters: ["<workspace...>"],
    help: {
      description:
        "Bring one or more workspaces' changes into this checkout as one commit on alpha, and push it. The checks are those of `mise run commit`.",
    },
    flags: {
      message: {
        type: String,
        alias: "m",
        description: "Commit message; required unless --dry-run",
      },
      dryRun: {
        type: Boolean,
        default: false,
        description: "Show the paths and refusals; change nothing here",
      },
    },
  });
  const { message = "", dryRun } = parsed.flags;
  if (!dryRun && message.trim() === "") {
    process.stderr.write("land: -m <message> is required\n");
    return 2;
  }
  const landed = await land(REPO_ROOT, parsed._.workspace, message, dryRun);
  if (landed.isOk()) return 0;
  process.stderr.write(`land: ${landed.error._tag}: ${landed.error.message}\n`);
  return 1;
}

if (import.meta.main) process.exitCode = await main();
