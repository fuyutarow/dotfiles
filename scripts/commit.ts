#!/usr/bin/env bun
// `mise run commit -- -m "<message>" -- <path>...`: record exactly the named files on this workspace's line of work.
// Nothing shared moves and nothing is checked: `mise run push` checks the tree that leaves.
// Exit: 0 recorded; 1 refused, nothing recorded; 2 usage.
import { $ } from "bun";
import { cli } from "cleye";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import {
  changedFiles,
  exactly,
  isOwnWorkspace,
  jj,
  WRITER,
  writerId,
} from "#root/jj.ts";

/** The request does not say what to record. */
class CommitRefused extends TaggedError("CommitRefused")<{ message: string }> {}

const under = (path: string, file: string): boolean =>
  path === "." ||
  file === path ||
  file.startsWith(`${path.replace(/\/$/u, "")}/`);

/** The message with its writer in the last paragraph of trailers, or in one of its own. */
export function signed(message: string, writer: string): string {
  const text = message.trimEnd();
  const last = text.split("\n\n").slice(1).at(-1) ?? "";
  const trailers =
    last !== "" &&
    last.split("\n").every((line) => /^[A-Za-z][\w-]*: \S/u.test(line));
  return `${text}${trailers ? "\n" : "\n\n"}${WRITER}: ${writer}\n`;
}

export async function commit(
  cwd: string,
  message: string,
  named: string[],
  writer = writerId(),
): Promise<Result<string, CommitRefused>> {
  const refused = (text: string) =>
    Result.err(new CommitRefused({ message: text }));
  const root = (await jj(cwd, ["root"])).trim();
  // jj leaves a new file above snapshot.max-new-file-size out with a warning; the commit would lose it silently.
  const snapshot = await $`jj status`.cwd(root).nothrow().quiet();
  const warning = snapshot.stderr.toString().trim();
  if (snapshot.exitCode !== 0 || warning.includes("Refused to snapshot"))
    return refused(`jj did not record every file:\n${warning}`);
  if (named.includes(".") && !isOwnWorkspace(root))
    return refused(
      "`.` takes every change here, and other sessions write in this checkout: name the files",
    );
  const changed = await changedFiles(root, ["-r", "@"]);
  const unknown = named.filter(
    (path) =>
      !changed.some((file) => under(path, file.from) || under(path, file.to)),
  );
  if (unknown.length > 0) return refused(`no change at ${unknown.join(", ")}`);
  // A rename is one change: both of its names, or the old file stays.
  const files = changed.flatMap(({ from, to }) =>
    named.some((path) => under(path, from) || under(path, to))
      ? [from, to]
      : [],
  );
  await jj(root, [
    "commit",
    "-m",
    signed(message, writer),
    "--",
    ...exactly(files),
  ]);
  return Result.ok(
    (
      await jj(root, [
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        'commit_id.short() ++ " " ++ description.first_line()',
      ])
    ).trim(),
  );
}

async function main(): Promise<number> {
  const parsed = cli({
    name: "commit",
    strictFlags: true,
    parameters: ["<path...>"],
    help: {
      description:
        "Record the named files on this workspace's line of work. `mise run push` checks and publishes them.",
    },
    flags: {
      message: { type: String, alias: "m", description: "Commit message" },
      file: { type: String, alias: "F", description: "Read it from a file" },
    },
  });
  const { file, message } = parsed.flags;
  const text =
    file === undefined ? (message ?? "") : await Bun.file(file).text();
  if (text.trim() === "") {
    process.stderr.write("commit: -m <message> or -F <file> is required\n");
    return 2;
  }
  const done = await commit(process.cwd(), text, parsed._.path);
  if (done.isErr()) {
    process.stderr.write(`commit: ${done.error.message}\n`);
    return 1;
  }
  process.stdout.write(`${done.value}\n`);
  return 0;
}

if (import.meta.main) process.exitCode = await main();
