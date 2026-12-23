// What commit.ts and push.ts ask jj. A jj that fails where it has nothing to refuse is a defect and throws.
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
