// What commit.ts and push.ts ask jj. A jj that fails where it has nothing to refuse is a defect and throws.
import { basename, dirname } from "node:path";
import { userInfo } from "node:os";
import { $ } from "bun";

export const jj = (cwd: string, args: string[]): Promise<string> =>
  $`jj ${args}`.cwd(cwd).quiet().text();

/** Filesets for exactly these files, whatever characters their names have. */
export const exactly = (files: string[]): string[] =>
  [...new Set(files)].map((file) => `root-file:${JSON.stringify(file)}`);

/** Both names of each changed file; `--name-only` gives a renamed file's new name alone. */
export async function changedFiles(
  cwd: string,
  range: string[],
): Promise<{ from: string; to: string }[]> {
  const text = await jj(cwd, [
    "diff",
    ...range,
    "-T",
    'source.path() ++ "\\0" ++ target.path() ++ "\\n"',
  ]);
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [from = "", to = ""] = line.split("\0");
      return { from, to };
    });
}

/** The commit id of a revset that names one commit, or "" when it names none. */
export const commitId = async (cwd: string, revset: string): Promise<string> =>
  (
    await jj(cwd, [
      "log",
      "--no-graph",
      "-r",
      `present(${revset})`,
      "-T",
      "commit_id",
    ])
  ).trim();

/** `agx ws add` makes <repo>.ws/ws_<slug>, a checkout with one writer. Any other checkout is shared. */
export const isOwnWorkspace = (root: string): boolean =>
  dirname(root).endsWith(".ws") && basename(root).startsWith("ws_");

/** Who runs this command: the agent's session, which survives a new login, or the person at the terminal. */
export function writerId(env: NodeJS.ProcessEnv = process.env): string {
  const claude = env["CLAUDE_CODE_SESSION_ID"] ?? "";
  if (claude !== "") return `claude:${claude}`;
  const codex = env["CODEX_SESSION_ID"] ?? "";
  if (codex !== "") return `codex:${codex}`;
  return `person:${userInfo().username}`;
}

/** The trailer commit.ts writes and push.ts reads; never typed by hand. */
export const WRITER = "Written-In";
