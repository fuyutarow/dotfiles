// PreToolUse gate (matcher: Bash), Claude and Codex — in a repository whose mise tasks define `commit`, deny the jj commands
// that go around it.
//
// Where the repository checks at the push (it has a `push:check` task), only a bare `jj commit` is denied: `commit` signs what
// it records, and a push refuses an unsigned commit in a shared checkout. Reworking one's own unpublished commits is free there.
// Elsewhere the check runs at the commit, so `jj commit`, `jj squash` and `jj split` would all skip it: on 2026-11-16..17 a
// firedancer session committed for days past a failing lint. A deny rule in .claude/settings.json cannot carry this: Claude
// applies it to every directory of the session, also to repositories that prescribe a bare `jj commit`.
//
// Which repo: each command is judged where it runs — parseShell gives every command its own cwd (the session cwd moved
// by the `cd`s before it) and treats heredoc bodies and quoted words as data, so `cd ~/rrv2 && jj commit` in a session
// started in firedancer is judged in rrv2, and a test file written through a heredoc that mentions `jj commit` is not
// a commit. When the command cannot be parsed, the text is split at shell operators and judged at bashCwd (fail closed).
// `jj`, `command jj` and `env jj` are matched. The gated commit spawns jj from bun, not through this tool.
// FAIL CLOSED (run.sh --fail-closed): a hook error denies.
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { fileFailure, type FileUnusable } from "@dotfiles/shared/src/files.ts";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  miseTasks,
  type MiseTasksUnreadable,
} from "@dotfiles/shared/src/mise-tasks.ts";
import { parseShell } from "@dotfiles/shared/src/shell-syntax.ts";
import { bashCwd, decidePre, readStdinJson } from "#root/lib.ts";
import { strAt } from "#root/narrow.ts";

const SEGMENT_SPLIT = /&&|\|\||[;|\n]|\$\(|`|\(|\)/u;
const BARE_COMMIT =
  /^(?:(?:command|env)\s+)?jj\s+(?:(?:--?\S+(?:\s+\S+)?)\s+)*?(commit|squash|split)(?:\s|$)/u;
const VERBS = new Set(["commit", "squash", "split"]);

/** The commit verb of one command's words (`jj [global flags] <verb>`), behind `command` or `env`. */
export function verbOfWords(words: readonly string[]): string | undefined {
  let i = 0;
  while (i < words.length && (words[i] === "command" || words[i] === "env"))
    i += 1;
  if (words[i] !== "jj") return undefined;
  for (let k = i + 1; k < words.length; k += 1) {
    const w = words[k] ?? "";
    if (w.startsWith("-")) continue;
    return VERBS.has(w) ? w : undefined;
  }
  return undefined;
}

/** Text fallback: the commit verb of the first segment that starts with jj. */
export function bareCommitVerb(command: string): string | undefined {
  for (const segment of command.split(SEGMENT_SPLIT)) {
    const match = BARE_COMMIT.exec(segment.trim());
    if (match !== null) return match[1];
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
    const verb = verbOfWords(c.words);
    return verb === undefined ? [] : [{ verb, cwd: c.cwd }];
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

/** The repository around `start` that has a commit task, and whether its checks run at the push. */
async function gatedRoot(
  start: string,
): Promise<
  Result<
    { root: string; atPush: boolean } | null,
    MiseTasksUnreadable | FileUnusable
  >
> {
  let current = resolve(start);
  for (;;) {
    const declares = await isFile(join(current, "mise.toml"));
    if (declares.isErr()) return Result.err(declares.error);
    if (declares.value) {
      const root = current;
      return (await miseTasks(root)).map((tasks) =>
        Object.hasOwn(tasks, "commit")
          ? { root, atPush: Object.hasOwn(tasks, "push:check") }
          : null,
      );
    }
    const parent = dirname(current);
    if (parent === current) return Result.ok(null);
    current = parent;
  }
}

type Outcome =
  | { kind: "deny"; message: string }
  | { kind: "error"; message: string }
  | null;

class CommandUnjudged extends TaggedError("CommandUnjudged")<{
  message: string;
}> {}

async function main(): Promise<Outcome> {
  const payload = readStdinJson();
  if (payload === undefined)
    return { kind: "error", message: "invalid JSON payload" };
  if (strAt(payload, "tool_name") !== "Bash") return null;
  const command = strAt(payload, "tool_input", "command");
  if (command === undefined || command === "") return null;
  const cwd = strAt(payload, "cwd");
  const sessionCwd = cwd !== undefined && cwd !== "" ? cwd : process.cwd();
  for (const site of commitSites(command, sessionCwd, bashCwd(payload))) {
    const root = await gatedRoot(site.cwd);
    if (root.isErr()) return { kind: "error", message: root.error.message };
    if (root.value === null) continue;
    if (!root.value.atPush)
      return {
        kind: "deny",
        message: `${root.value.root} checks at the commit; bare \`jj ${site.verb}\` skips that`,
      };
    if (site.verb === "commit")
      return {
        kind: "deny",
        message: `bare \`jj commit\` leaves out the writer that ${root.value.root} asks for at the push`,
      };
  }
  return null;
}

if (import.meta.main) {
  const r = await Result.tryPromise({
    try: main,
    catch: (cause) => new CommandUnjudged({ message: errorMessage(cause) }),
  });
  if (r.isOk() && r.value !== null && r.value.kind === "deny") {
    // SINGLE-AXIS: one question (does this command commit around the repo's gate?)
    decidePre(
      "deny",
      `gated-commit: ${r.value.message}. Use the task: mise run commit -- -m '<message>' -- <path>...`,
    );
  } else if (r.isOk() && r.value !== null && r.value.kind === "error") {
    // FATAL: the command could not be judged; fail closed with the cause
    decidePre(
      "deny",
      `gated-commit: could not evaluate (${r.value.message}) — failing closed.`,
    );
  } else if (r.isErr()) {
    // FATAL: the command could not be judged; fail closed with the cause
    decidePre(
      "deny",
      `gated-commit: could not evaluate (${errorMessage(r.error)}) — failing closed.`,
    );
  }
  process.exitCode = 0;
}
