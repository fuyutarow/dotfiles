// mise run loc: the files and lines of what ships, of its tests and of the tools. The rows follow from the folders, so a new
// tool or skill needs no change here. jj says which files are ours, scc counts them, and each must come back exactly once.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { type NothingListed, trackedFiles } from "#root/tracked-files.ts";

const CountedFile = z.object({
  Location: z.string(),
  Lines: z.number(),
  Code: z.number(),
  Comment: z.number(),
  Blank: z.number(),
});
type CountedFile = z.output<typeof CountedFile>;
const Languages = jsonOf(z.array(z.object({ Files: z.array(CountedFile) })));

const NOT_OURS = /(?:^|\/)\.[^/]*\/|^archives\/|^agents\/hooks\/vendor\//u;
const PROGRAM =
  /\.(?:[cm]?[jt]sx?|sh|bash|zsh|py|jl|rs|cs|lua|swift|go|ps1)(?:\.(?:mac|wsl|win))?$/u;
// Shell startup files have no extension that scc knows; it must be told that they are shell.
const STARTUP =
  "(?:^|/)(?:zshrc|zshenv|bashrc|bash_profile|zprofile\\.(?:mac|wsl))$";

/** A program by its name; `script` says that a file without an extension starts with `#!`. */
export const isSource = (path: string, script: boolean): boolean =>
  !NOT_OURS.test(path) &&
  (script || PROGRAM.test(path) || new RegExp(STARTUP, "u").test(path));

const groupOf = ([top = "", next = "", ...rest]: string[]): string => {
  if (next === "") return "(root)";
  if (top === "tools") return next === "repo" ? "tools/repo" : "tools/*";
  const named = next === "hooks" || next === "skills";
  return top === "agents" && named && rest.length > 0 ? `agents/${next}` : top;
};

/** `tools/smart-open/tests/a.ts` is in `test tools/*`, and a folder that nothing names has its own row. */
export const rowOf = (path: string): string => {
  const parts = path.split("/");
  const test =
    parts.slice(0, -1).includes("tests") || parts.at(-1)?.includes(".test.");
  return `${test === true ? "test " : ""}${groupOf(parts)}`;
};

const SHIPS = [
  "agents/hooks",
  "agents/skills",
  "agents",
  "config",
  "standard-presets",
  "tools/*",
];
/** What ships, then its tests, then the tools of this repository and their tests. */
const rankOf = (row: string): number => {
  const group = row.replace(/^test /u, "");
  const tier = (group === "tools/repo" ? 2 : 0) + (row === group ? 0 : 1);
  const place = SHIPS.indexOf(group);
  return tier * 100 + (place === -1 ? SHIPS.length : place);
};

const line = (name: string, cells: readonly (string | number)[]): string =>
  `${name.padEnd(24)}${cells.map((cell) => cell.toLocaleString("en-US").padStart(10)).join("")}\n`;

const lineOf = (name: string, files: readonly CountedFile[]): string => {
  const sum = (key: "Lines" | "Code" | "Comment" | "Blank"): number =>
    files.reduce((total, file) => total + file[key], 0);
  return line(name, [
    files.length,
    sum("Lines"),
    sum("Code"),
    sum("Comment"),
    sum("Blank"),
  ]);
};

const RULE = `${"-".repeat(74)}\n`;
const table = (files: readonly CountedFile[]): string =>
  [
    line("", ["Files", "Lines", "Code", "Comments", "Blanks"]),
    RULE,
    ...[...Map.groupBy(files, ({ Location }) => rowOf(Location))]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .toSorted(([a], [b]) => rankOf(a) - rankOf(b))
      .map(([name, some]) => lineOf(name, some)),
    RULE,
    lineOf("total", files),
  ].join("");

const isScript = async (file: string): Promise<boolean> =>
  (await Bun.file(file).slice(0, 2).text()) === "#!";

/** The tracked programs of our own. A link is left out: what it points at is counted where it stands. */
const sources = async (
  root: string,
): Promise<Result<string[], NothingListed>> => {
  const listed = await trackedFiles({
    pathspecs: ["**"],
    expectNonEmpty: true,
    root,
  });
  if (listed.isErr()) return Result.err(listed.error);
  const kept = await Promise.all(
    listed.value.map(async (path) => {
      const file = join(root, path);
      if (!(await lstat(file)).isFile()) return [];
      const bare = !path.slice(path.lastIndexOf("/") + 1).includes(".");
      return isSource(path, bare && (await isScript(file))) ? [path] : [];
    }),
  );
  return Result.ok(kept.flat());
};

const main = async (): Promise<void> => {
  const listed = await sources(REPO_ROOT);
  if (listed.isErr()) {
    process.stderr.write(`${listed.error.message}\n`);
    process.exitCode = 1;
    return;
  }
  const paths = listed.value;
  const { exitCode, stdout, stderr } =
    await Bun.$`scc --by-file --format json --count-as-pattern ${`re:${STARTUP}:Startup:Shell`} ${paths}`
      .cwd(REPO_ROOT)
      .quiet()
      .nothrow();
  const counted = Languages.safeParse(stdout.toString());
  if (exitCode !== 0 || !counted.success) {
    process.stderr.write(
      `scc did not count. Run: mise install\n${stderr.toString()}`,
    );
    process.exitCode = 1;
    return;
  }
  const files = counted.data.flatMap(({ Files }) => Files);
  const seen = new Set(files.map(({ Location }) => Location));
  const missed = paths.filter((path) => !seen.has(path));
  if (missed.length > 0 || files.length !== paths.length) {
    process.stderr.write(
      `scc counted ${files.length} of ${paths.length} files. Name their language in tools/repo/loc.ts:\n${missed.join("\n")}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(table(files));
};

if (import.meta.main) await main();
