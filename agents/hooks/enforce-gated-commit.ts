// PreToolUse gate (matcher: Bash), Claude and Codex — in a repository whose mise tasks define `commit`, deny the jj commands
// that go around it.
//
// Where the repository checks at the push (it has a `push:check` task), only a bare `jj commit` is denied: it leaves out who
// wrote the commit and goes around what the repository's own `commit` refuses. Reworking one's own unpublished commits is free there.
// Elsewhere the check runs at the commit, so `jj commit`, `jj squash` and `jj split` would all skip it: on 2026-11-16..17 a
// firedancer session committed for days past a failing lint. A deny rule in .claude/settings.json cannot carry this: Claude
// applies it to every directory of the session, also to repositories that prescribe a bare `jj commit`.
//
// Where the repository has a `push` task, a bare `jj git push` is denied too: the task checks the tree and loses no other push, and on a
// private repository of a free plan nothing on GitHub's side guards the branch.
//
// Which repo: each command is judged where it runs, or in the repository that -R names — parseShell gives every command its own cwd (the session cwd moved
// by the `cd`s before it) and treats heredoc bodies and quoted words as data, so `cd ~/rrv2 && jj commit` in a session
// started in firedancer is judged in rrv2, and a test file written through a heredoc that mentions `jj commit` is not
// a commit. When the command cannot be parsed, the text is split at shell operators and judged at bashCwd (fail closed).
// `jj`, `command jj` and `env jj` are matched. The gated commit spawns jj from bun, not through this tool.
// FAIL CLOSED (run.sh --fail-closed): a hook error denies.
import { Result } from "@dotfiles/shared/src/result.ts";
import { fileFailure, type FileUnusable } from "@dotfiles/shared/src/files.ts";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  miseTasks,
  type MiseTasksUnreadable,
} from "@dotfiles/shared/src/mise-tasks.ts";
import { parseShell } from "@dotfiles/shared/src/shell-syntax.ts";
import { bashCwd, guardBash } from "#root/lib.ts";

const SEGMENT_SPLIT = /&&|\|\||[;|\n]|\$\(|`|\(|\)/u;
const BARE_COMMIT =
  /^(?:(?:command|env)\s+)?jj\s+(?:(?:--?\S+(?:\s+\S+)?)\s+)*?(commit|squash|split|git\s+push)(?:\s|$)/u;
const VERBS = new Set(["commit", "squash", "split"]);
/** The global flags of jj whose value may be the next word. */
const VALUED = new Set([
  "-R",
  "--repository",
  "--at-operation",
  "--at-op",
  "--color",
  "--config",
  "--config-file",
]);

/** Where jj stands in the words, behind `command`, `env A=1` or `mise exec … --`; -1 when they run something else. */
function jjAt(words: readonly string[]): number {
  let i = 0;
  if (words[0] === "mise" && (words[1] === "exec" || words[1] === "x"))
    i = words.indexOf("--") + 1;
  while (
    words[i] === "command" ||
    words[i] === "env" ||
    /^\w+=/u.test(words[i] ?? "")
  )
    i += 1;
  return words[i] === "jj" ? i : -1;
}

type JjCall = { verb: string; repository?: string };

/** One word of jj's: the repository it names, and whether the next word is its value. */
function flagOf(
  word: string,
  next: string | undefined,
): { repository?: string; takesNext: boolean } {
  const [flag = "", value] = word.startsWith("--")
    ? word.split("=", 2)
    : [word];
  const takesNext = VALUED.has(flag) && value === undefined;
  const named = /^-R./u.test(word) ? word.slice(2) : (value ?? next);
  const isRepository = /^(?:-R.*|--repository)$/u.test(flag);
  return isRepository && named !== undefined
    ? { repository: named, takesNext }
    : { takesNext };
}

/** What one command's words do that a task does instead (commit, squash, split, git push), and the repository that -R names. */
export function callOfWords(words: readonly string[]): JjCall | undefined {
  const start = jjAt(words);
  if (start === -1) return undefined;
  const plain: string[] = [];
  let found: { repository?: string } = {};
  // -R may also stand after the verb and its files; what follows -- is no flag.
  const end = words.indexOf("--", start);
  for (let k = start + 1; k < (end === -1 ? words.length : end); k += 1) {
    const word = words[k] ?? "";
    if (!word.startsWith("-")) {
      plain.push(word);
      continue;
    }
    const { repository, takesNext } = flagOf(word, words[k + 1]);
    if (repository !== undefined) found = { repository };
    if (takesNext) k += 1;
  }
  const [first = "", second] = plain;
  if (VERBS.has(first)) return { verb: first, ...found };
  const asks = words.includes("--help") || words.includes("-h");
  return first === "git" && second === "push" && !asks
    ? { verb: "git push", ...found }
    : undefined;
}

/** Text fallback: the commit verb of the first segment that starts with jj. */
export function bareCommitVerb(command: string): string | undefined {
  for (const segment of command.split(SEGMENT_SPLIT)) {
    const match = BARE_COMMIT.exec(segment.trim());
    if (match !== null) return match[1]?.replace(/\s+/u, " ");
  }
  return undefined;
}

/** Every (verb, cwd) pair of the command that commits: parsed commands, or the text fallback at bashCwd. */
export function commitSites(
  command: string,
  cwd: string,
  endCwd: string,
): { verb: string; cwd: string }[] {
  const parsed = parseShell(command, cwd);
  if (parsed === undefined) {
    const verb = bareCommitVerb(command);
    return verb === undefined ? [] : [{ verb, cwd: endCwd }];
  }
  return parsed.commands.flatMap((c) => {
    if (c.header) return [];
    const call = callOfWords(c.words);
    return call === undefined
      ? []
      : [{ verb: call.verb, cwd: resolve(c.cwd, call.repository ?? "") }];
  });
}

async function isFile(path: string): Promise<Result<boolean, FileUnusable>> {
  const result = await Result.tryPromise({
    try: () => stat(path),
    catch: fileFailure(path),
  });
  if (result.isOk()) return Result.ok(result.value.isFile());
  return result.error._tag === "FileAbsent"
    ? Result.ok(false)
    : Result.err(result.error);
}

/** The repository around `start`, and which of the tasks it has; its checks run at the push when it has push:check. */
async function gatedRoot(
  start: string,
): Promise<Result<Tasks | null, MiseTasksUnreadable | FileUnusable>> {
  let current = resolve(start);
  for (;;) {
    const declares = await isFile(join(current, "mise.toml"));
    if (declares.isErr()) return Result.err(declares.error);
    if (declares.value) {
      const root = current;
      return (await miseTasks(root)).map((tasks) => ({
        root,
        commit: Object.hasOwn(tasks, "commit"),
        push: Object.hasOwn(tasks, "push"),
        atPush: Object.hasOwn(tasks, "push:check"),
      }));
    }
    const parent = dirname(current);
    if (parent === current) return Result.ok(null);
    current = parent;
  }
}

const TASK = "Use the task: mise run commit -- -m '<message>' -- <path>...";

type Tasks = { root: string; commit: boolean; push: boolean; atPush: boolean };

/** Why this command may not run in a repository with these tasks. */
function refusal(verb: string, tasks: Tasks): string | undefined {
  const { root } = tasks;
  if (verb === "git push")
    return tasks.push
      ? `bare \`jj git push\` goes around the task of ${root}, which checks what leaves. Use the task: mise run push`
      : undefined;
  if (!tasks.commit) return undefined;
  if (!tasks.atPush)
    return `${root} checks at the commit; bare \`jj ${verb}\` skips that. ${TASK}`;
  return verb === "commit"
    ? `bare \`jj commit\` goes around the task of ${root}: it leaves out who wrote the commit, and what the task refuses. ${TASK}`
    : undefined;
}

if (import.meta.main)
  await guardBash("gated-commit", async ({ command, cwd, payload }) => {
    for (const site of commitSites(command, cwd, bashCwd(payload))) {
      const tasks = await gatedRoot(site.cwd);
      if (tasks.isErr()) return Result.err(tasks.error);
      if (tasks.value === null) continue;
      const why = refusal(site.verb, tasks.value);
      if (why !== undefined) return Result.ok(why);
    }
    return Result.ok(undefined);
  });
