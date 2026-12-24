// PreToolUse gate (matcher: Grep|Glob|Bash): in an operational ccc-registered project, a recursive
// search from a folder goes through `rr`, and so does every direct ccc search, grep and index.
// A search in named files, a filter on another command's output and a path that is not known before
// the command runs pass: forbidden forms cannot be listed completely, and each extra rule refused
// more reads than searches (2026-12-24 sample: 95 of 100 stdin refusals searched no folder).
//
// FAIL CLOSED on hook errors. Outside a registered project, or when ccc is unavailable, stay silent.
// Vendor-neutral (agents/hooks/hooks.toml): Codex sends tool_name "Bash" and has no Grep or Glob.

import { peek } from "@dotfiles/shared/src/peek.ts";
import { exists } from "@dotfiles/shared/src/files.ts";
import { constants, statSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bashCwd } from "@dotfiles/shared/src/bash-cwd.ts";
import { findExe } from "@dotfiles/shared/src/find-executable.ts";
import { strAt } from "@dotfiles/shared/src/shape.ts";
import {
  physicalPath,
  readPath,
  shellQuote,
} from "@dotfiles/shared/src/read-path.ts";
import {
  type ShellCommand,
  effective,
  parseShell,
} from "@dotfiles/shared/src/shell-syntax.ts";

// Text fallbacks for a command the parser cannot read. Only the ccc and index refusals use them.
const WRAPPED = String.raw`(^|[|;&(]|\bthen\b|\bdo\b)\s*(?:(?:sudo|command|time|nice)\s+|(?:\S*\/)?env(?:\s+[A-Za-z_]\w*=\S+)*\s+|timeout(?:\s+--\S+)*\s+\S+\s+)*`;
const CCC_SEARCH = new RegExp(
  WRAPPED + String.raw`(?:\S*\/)?ccc\s+(search|grep)\b`,
  "u",
);
const CCC_INDEX = new RegExp(
  WRAPPED +
    String.raw`(?:(?:\S*\/)?ccc\s+(?:index|init|mcp)\b|(?:uvx|uv|bunx|npx)\b[^|;&]*\b(?:ccc|cocoindex-code)\s+(?:index|init|mcp)\b|(?:\S*\/)?python(?:3(?:\.\d+)?)?\b[^|;&]*\s-m\s+cocoindex_code(?:\.cli\s+(?:index|init|mcp))?\b)`,
  "u",
);
const RR_INDEX_OVERRIDE = new RegExp(
  WRAPPED +
    String.raw`(?:rr|repo-retrieve)\s+index\b[^|;&]*--accept-plan(?:=\S+)?`,
  "u",
);
const NESTED_CCC =
  /\b(?:ba|z|da)?sh\s+-c\s+(?:"[^"\n]*\bccc\s+(?:search|grep)\b|'[^'\n]*\bccc\s+(?:search|grep)\b)/u;
const CCC_INDEX_ACTIONS = new Set(["index", "init", "mcp"]);
const PACKAGE_RUNNERS = new Set(["uvx", "uv", "bunx", "npx"]);
const RUNTIMES = /^(?:python(?:3(?:\.\d+)?)?|node|bun|ruby|perl)$/u;

// Resolved through the real path: the hook runs from ~/.agents/hooks (a symlink to this dir), and
// the router lives in tools/repo-retrieve/ of the repo, not beside the link.
const ROUTER = join(dirname(import.meta.path), "repo-retrieve.ts");
// What to tell the caller to type: the short PATH command when it resolves to THIS router (the
// package bin from `bun link`), else the long path that always exists beside this hook. Every deny
// used to print the long form, so agents copied `bun ~/.claude/hooks/repo-retrieve.ts …` forever
// although `repo-retrieve` was installed (2026-10-01, owner: 「ずっとこれに耐えるしかないの？？」).
const ROUTER_COMMAND = await (async (): Promise<string> => {
  const isThisRouter = async (name: string): Promise<boolean> => {
    const onPath = Bun.which(name);
    if (onPath === null) return false;
    // It only chooses the shorter of two commands to show.
    const [here, router] = await Promise.all(
      [onPath, ROUTER].map((path) => peek(realpath(path), undefined)),
    );
    return router !== undefined && here === router;
  };
  if (await isThisRouter("rr")) return "rr";
  if (await isThisRouter("repo-retrieve")) return "repo-retrieve";
  return `bun ${ROUTER}`;
})();

function startPath(payload: unknown): string {
  if (strAt(payload, "tool_name") === "Bash") return bashCwd(payload);

  const payloadCwd = strAt(payload, "cwd");
  const cwd =
    payloadCwd !== undefined && payloadCwd !== "" ? payloadCwd : process.cwd();
  const raw = strAt(payload, "tool_input", "path");
  if (raw === undefined || raw === "") return cwd;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}

/**
 * **Governed repos are exempt: judgment lives in one place, and here it is not that place.**
 *
 * WHY (2026-09-01, the commissioner's ruling, after arms were measurably stuck):
 *   This hook denies Grep/Bash and directs the arm to `repo-retrieve.ts` — a large body of
 *   judgment living in a repo that declares no governance, invisible to the governed repo's
 *   own gate, registered under no protocol verb. **A repo cannot govern what it cannot see.**
 *   The arm was caught between the two: the governance layer could not lift this denial, and
 *   the denial's own route was returning NO_INDEX in a loop.
 *
 *   Where a repo declares governance (`rnd.config.json`), that repo's gate owns which searches
 *   are allowed. This one steps aside — **not because raw search became safe there, but because
 *   two judgments over the same act cannot both be authoritative.** Outside governed repos
 *   nothing changes: the ban stands exactly as before.
 */
function governedRepo(start: string): Promise<string | null> {
  return findAncestorContaining(start, "rnd.config.json");
}

function registeredProject(start: string): Promise<string | null> {
  return findAncestorContaining(start, ".cocoindex_code", "settings.yml");
}

// Shared ancestor walk for `governedRepo` and `registeredProject`: both look for a marker
// file, differing only in which one. `start` may be a file or directory, and may not exist —
// throwIfNoEntry:false then reports no stat, and the walk falls back to treating `start`
// itself as the starting point.
async function findAncestorContaining(
  start: string,
  ...marker: string[]
): Promise<string | null> {
  // A path that cannot be looked at is walked up from all the same; only its own name is then one step too many.
  const st = await peek(stat(start), undefined);
  let current = resolve(st?.isDirectory() === false ? dirname(start) : start);
  for (;;) {
    if (await exists(join(current, ...marker))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function cccIsAvailable(): boolean {
  return (
    findExe("ccc", [
      join(homedir(), ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]) !== null
  );
}

function isHelpArgs(args: string[]): boolean {
  return (
    args.length === 2 &&
    (args[0] === "index" || args[0] === "init") &&
    (args[1] === "--help" || args[1] === "-h")
  );
}

function isCccActionHelp(eff: { name: string; args: string[] }): boolean {
  if (eff.name === "ccc") return isHelpArgs(eff.args);
  if (PACKAGE_RUNNERS.has(eff.name))
    return eff.args.some(
      (arg, index) =>
        (arg === "ccc" || arg === "cocoindex-code") &&
        isHelpArgs(eff.args.slice(index + 1)),
    );
  if (RUNTIMES.test(eff.name))
    return eff.args.some(
      (arg, index) =>
        arg === "-m" &&
        eff.args[index + 1] === "cocoindex_code.cli" &&
        isHelpArgs(eff.args.slice(index + 2)),
    );
  return false;
}

function isIndexStart(eff: { name: string; args: string[] }): boolean {
  if (eff.name === "ccc") return CCC_INDEX_ACTIONS.has(eff.args[0] ?? "");
  if (isRrAcceptPlan(eff)) return true;
  if (PACKAGE_RUNNERS.has(eff.name))
    return eff.args.some(
      (arg, index) =>
        ((arg === "ccc" || arg === "cocoindex-code") &&
          CCC_INDEX_ACTIONS.has(eff.args[index + 1] ?? "")) ||
        ((arg === "rr" || arg === "repo-retrieve") &&
          eff.args[index + 1] === "index" &&
          hasAcceptPlanFlag(eff.args.slice(index + 2))),
    );
  return (
    RUNTIMES.test(eff.name) &&
    eff.args.some(
      (arg, index) =>
        arg === "-m" &&
        (eff.args[index + 1] === "cocoindex_code" ||
          (eff.args[index + 1] === "cocoindex_code.cli" &&
            CCC_INDEX_ACTIONS.has(eff.args[index + 2] ?? ""))),
    )
  );
}

function hasAcceptPlanFlag(args: string[]): boolean {
  return args.some(
    (arg) => arg === "--accept-plan" || arg.startsWith("--accept-plan="),
  );
}

function isRrAcceptPlan(eff: { name: string; args: string[] }): boolean {
  if (PACKAGE_RUNNERS.has(eff.name))
    return eff.args.some(
      (arg, index) =>
        (arg === "rr" || arg === "repo-retrieve") &&
        eff.args[index + 1] === "index" &&
        hasAcceptPlanFlag(eff.args.slice(index + 2)),
    );
  if (
    (eff.name === "rr" || eff.name === "repo-retrieve") &&
    eff.args[0] === "index"
  )
    return hasAcceptPlanFlag(eff.args.slice(1));
  if (
    eff.name === "bun" &&
    /(?:^|\/)repo-retrieve\.ts$/u.test(eff.args[0] ?? "") &&
    eff.args[1] === "index"
  )
    return hasAcceptPlanFlag(eff.args.slice(2));
  return false;
}

function hasRrAcceptPlan(command: string | undefined, cwd: string): boolean {
  if (command === undefined || command === "") return false;
  const parsed = parseShell(command, cwd);
  if (parsed !== undefined)
    return parsed.commands.some((segment) => {
      const eff = effective(segment);
      return eff !== undefined && isRrAcceptPlan(eff);
    });
  return RR_INDEX_OVERRIDE.test(command);
}

/** What one command walks: the folders as spelled, and the `rr` call that asks the same thing. */
type Walk = { readonly paths: string[]; readonly ask: string };

type Options = {
  readonly flags: string[];
  readonly values: Map<string, string>;
  readonly positionals: string[];
  readonly afterDashes: string[];
};

/** Read the option at `i` into `out` and return the index of the last word it used. */
function readOption(
  args: readonly string[],
  i: number,
  takes: ReadonlySet<string>,
  out: Options,
): number {
  const arg = args[i] ?? "";
  if (arg.startsWith("--")) {
    const [name = "", ...rest] = arg.split("=");
    out.flags.push(name);
    if (rest.length > 0) out.values.set(name, rest.join("="));
    else if (takes.has(name)) out.values.set(name, args[i + 1] ?? "");
    return rest.length === 0 && takes.has(name) ? i + 1 : i;
  }
  const letters = arg
    .slice(1)
    .split("")
    .map((letter) => `-${letter}`);
  const at = letters.findIndex((name) => takes.has(name));
  out.flags.push(...(at === -1 ? letters : letters.slice(0, at + 1)));
  if (at === -1) return i;
  const attached = arg.slice(at + 2);
  out.values.set(
    letters[at] ?? "",
    attached === "" ? (args[i + 1] ?? "") : attached,
  );
  return attached === "" ? i + 1 : i;
}

/** Split arguments; `valued` names the options whose value is the rest of the word or the next one. */
function options(args: readonly string[], valued: string): Options {
  const takes = new Set(valued.split(" "));
  const out: Options = {
    flags: [],
    values: new Map(),
    positionals: [],
    afterDashes: [],
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      out.afterDashes.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("-") && arg !== "-") i = readOption(args, i, takes, out);
    else out.positionals.push(arg);
  }
  return out;
}

const GREP_VALUED =
  "-e -f -m -A -B -C -d -D --regexp --file --max-count --after-context --before-context --context --include --exclude --exclude-dir --exclude-from --directories --label --color";
const RG_VALUED =
  "-e -f -m -A -B -C -g -t -T -M -j -E -d -r --regexp --file --max-count --after-context --before-context --context --glob --iglob --type --type-not --type-add --max-columns --threads --max-depth --replace --encoding --sort --sortr --color --colors";

/** grep, rg and git grep: the pattern comes first unless an option gave it; the rest are paths. */
function textSearch(o: Options, fixed: boolean) {
  const given = o.values.get("-e") ?? o.values.get("--regexp");
  const fromFile = o.values.has("-f") || o.values.has("--file");
  const words = [...o.positionals, ...o.afterDashes];
  const paths = given === undefined && !fromFile ? words.slice(1) : words;
  const pattern = given ?? (fromFile ? "<pattern>" : (words[0] ?? ""));
  const route =
    fixed || o.flags.includes("-F") || o.flags.includes("--fixed-strings")
      ? "text"
      : "regex";
  const fold = o.flags.includes("-i") ? " -i" : "";
  return { paths, ask: `${route}${fold} ${shellQuote(pattern)}` };
}

function filesAsk(glob: string | undefined): string {
  return `files ${shellQuote(glob === undefined ? "**/*" : `**/${glob}`)}`;
}

const oneLevel = (depth: string | undefined) => depth === "0" || depth === "1";

function findWalk(args: readonly string[]): Walk | undefined {
  const depth = args.indexOf("-maxdepth");
  if (depth !== -1 && oneLevel(args[depth + 1])) return undefined;
  const start = args.findIndex((arg) => !/^-[HLPO]/u.test(arg));
  const rest = start === -1 ? [] : args.slice(start);
  const end = rest.findIndex((arg) => /^[-(!)]/u.test(arg));
  const paths = end === -1 ? rest : rest.slice(0, end);
  const name = args.findIndex((arg) => /^-i?(?:name|path)$/u.test(arg));
  return {
    paths: paths.length > 0 ? paths : ["."],
    ask: filesAsk(name === -1 ? undefined : args[name + 1]),
  };
}

function walkOf(c: ShellCommand): Walk | undefined {
  const eff = effective(c);
  if (eff === undefined) return undefined;
  const { name, args } = eff;
  if (name === "find") return findWalk(args);
  if (name === "fd" || name === "fdfind") {
    const o = options(
      args,
      "-d -e -E -t -j -x -X -S --max-depth --extension --exclude --type --search-path --base-directory --max-results --color",
    );
    if (oneLevel(o.values.get("-d") ?? o.values.get("--max-depth")))
      return undefined;
    const [pattern, ...rest] = o.positionals;
    const paths = [
      ...rest,
      o.values.get("--search-path"),
      o.values.get("--base-directory"),
    ].filter((path) => path !== undefined);
    return {
      paths: paths.length > 0 ? paths : ["."],
      ask: filesAsk(pattern === undefined ? undefined : `*${pattern}*`),
    };
  }
  if (name === "tree") {
    const o = options(args, "-L -I -P -o");
    if (oneLevel(o.values.get("-L"))) return undefined;
    const paths = [...o.positionals, ...o.afterDashes];
    return {
      paths: paths.length > 0 ? paths : ["."],
      ask: filesAsk(undefined),
    };
  }
  if (["grep", "egrep", "fgrep", "ugrep"].includes(name)) {
    const o = options(args, GREP_VALUED);
    const recursive =
      o.flags.some((f) =>
        ["-r", "-R", "--recursive", "--dereference-recursive"].includes(f),
      ) || (o.values.get("-d") ?? o.values.get("--directories")) === "recurse";
    if (!recursive) return undefined;
    const search = textSearch(o, name === "fgrep");
    return search.paths.length > 0 ? search : { ...search, paths: ["."] };
  }
  if (["rg", "ripgrep", "ag", "ack"].includes(name)) {
    const o = options(args, RG_VALUED);
    if (
      o.flags.some((f) =>
        ["--help", "--version", "--type-list", "-V"].includes(f),
      ) ||
      oneLevel(o.values.get("--max-depth") ?? o.values.get("-d"))
    )
      return undefined;
    const listing = o.flags.includes("--files");
    const search = listing
      ? {
          paths: [...o.positionals, ...o.afterDashes],
          ask: filesAsk(o.values.get("-g") ?? o.values.get("--glob")),
        }
      : textSearch(o, false);
    if (search.paths.length > 0) return search;
    // With no path, rg reads its input when it has one and walks the cwd otherwise.
    const fed =
      !listing &&
      (c.sep === "|" ||
        c.heredocs.length > 0 ||
        c.redirects.some((r) => r.op.startsWith("<")));
    return fed ? undefined : { ...search, paths: ["."] };
  }
  if (name !== "git") return undefined;
  let rest = args;
  let base = ".";
  while (rest[0] === "-C" || rest[0] === "-c") {
    if (rest[0] === "-C") base = rest[1] ?? ".";
    rest = rest.slice(2);
  }
  if (rest[0] !== "grep") return undefined;
  const o = options(rest.slice(1), GREP_VALUED);
  const search = textSearch(o, false);
  // Without `--`, a word after the pattern that names nothing on disk is a revision.
  const paths =
    o.afterDashes.length > 0
      ? o.afterDashes
      : search.paths.filter(
          (path) =>
            statSync(resolve(c.cwd, base, path), { throwIfNoEntry: false }) !==
            undefined,
        );
  return {
    ...search,
    paths: (paths.length > 0 ? paths : ["."]).map((path) =>
      isAbsolute(path) || base === "." ? path : join(base, path),
    ),
  };
}

const isDirectory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The existing paths one spelled operand names; none when it is not known before the command runs. */
function namedPaths(
  spelled: string,
  c: ShellCommand,
  cwdKnown: boolean,
): string[] {
  const operand = spelled.replace(/^\$(?:PWD\b|\{PWD\})/u, c.cwd);
  const home = operand.startsWith("~/")
    ? join(homedir(), operand.slice(2))
    : operand;
  if (!cwdKnown && !isAbsolute(home) && !home.startsWith("$")) return [];
  const target = readPath(operand, c);
  if (target.resolved) return [target.path];
  const wildcard = home.search(/[*?[]/u);
  if (wildcard === -1 || /[$\u0060]/u.test(home)) return [];
  const slash = home.lastIndexOf("/", wildcard);
  const folder = resolve(c.cwd, home.slice(0, slash + 1));
  if (!isDirectory(folder)) return [];
  return Array.from(
    new Bun.Glob(home.slice(slash + 1)).scanSync({
      cwd: folder,
      onlyFiles: false,
    }),
    (match) => physicalPath(join(folder, match)),
  );
}

/** The registered project whose folder one of these paths is in. */
async function walkedProject(paths: string[]): Promise<string | null> {
  for (const path of paths.filter((found) => isDirectory(found))) {
    const project = await registeredProject(path);
    if (project !== null) return project;
  }
  return null;
}

type Refusal = {
  readonly shown: string;
  readonly project: string;
  readonly ask: string;
};

/** A direct ccc search or grep, judged by the project it runs in. */
async function cccRefusal(
  args: readonly string[],
  cwd: string,
  shown: string,
): Promise<Refusal[]> {
  const project = await registeredProject(cwd);
  const route = args[0] === "grep" ? "shape" : "about";
  const ask = `${route} ${shellQuote(args.slice(1).join(" "))}`;
  return project === null ? [] : [{ shown, project, ask }];
}

/**
 * Where the commands after this `cd` run, when the parser cannot say: it does not follow a `cd`
 * through a variable. undefined keeps the parser's cwd, null is a cwd not known before the run.
 */
function movedBy(
  c: ShellCommand,
  written: ShellCommand,
  moved: string | null | undefined,
): string | null | undefined {
  const lost = written.rawWords.some((word) => word.includes("$"));
  if (moved === undefined && !lost) return undefined;
  const to = effective(c)?.args[0] ?? "~";
  return (
    namedPaths(to, { ...c, cwd: moved ?? c.cwd }, moved !== null)[0] ?? null
  );
}

async function walkRefusal(
  c: ShellCommand,
  moved: string | null | undefined,
  shown: string,
): Promise<Refusal[]> {
  const walk = walkOf(c);
  if (walk === undefined) return [];
  const paths = walk.paths.flatMap((path) =>
    namedPaths(path, { ...c, cwd: moved ?? c.cwd }, moved !== null),
  );
  const project = await walkedProject(paths);
  return project === null ? [] : [{ shown, project, ask: walk.ask }];
}

/** A variable assigned a literal earlier in the same command is known before it runs. */
function assigned(c: ShellCommand, values: Map<string, string>): ShellCommand {
  const fill = (word: string): string =>
    word.replaceAll(
      /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/gu,
      (all: string, braced?: string, bare?: string) =>
        values.get(braced ?? bare ?? "") ?? all,
    );
  const own = /^[A-Za-z_]\w*=/u.test(c.words[0] ?? "") ? c.rawWords : [];
  for (const assignment of [...c.assignments, ...own]) {
    const [name = "", ...rest] = assignment.split("=");
    const value = rest.join("=").replaceAll(/^["']|["']$/gu, "");
    if (/\$\(|\u0060/u.test(value)) values.delete(name);
    else values.set(name, fill(value));
  }
  return {
    ...c,
    words: c.words.map((word) => fill(word)),
    rawWords: c.rawWords.map((word) => fill(word)),
  };
}

async function searchRefusals(
  command: string,
  cwd: string,
): Promise<Refusal[]> {
  const parsed = parseShell(command, cwd);
  if (parsed === undefined) {
    const searches = CCC_SEARCH.test(command) || NESTED_CCC.test(command);
    const project = searches ? await registeredProject(cwd) : null;
    return project === null
      ? []
      : [{ shown: "ccc search", project, ask: "about '<meaning>'" }];
  }
  const refusals: Refusal[] = [];
  let moved: string | null | undefined;
  let nested = false;
  const values = new Map<string, string>();
  for (const written of parsed.commands) {
    const c = assigned(written, values);
    // A nested script starts where the parser says, not where the outer one went.
    if (c.nested && !nested) moved = undefined;
    nested = c.nested;
    const eff = effective(c);
    if (eff === undefined) continue;
    if (eff.name === "cd" || eff.name === "pushd") {
      moved = movedBy(c, written, moved);
      continue;
    }
    const shown = c.words.join(" ").slice(0, 160);
    const direct =
      eff.name === "ccc" && ["search", "grep"].includes(eff.args[0] ?? "");
    refusals.push(
      ...(direct
        ? await cccRefusal(eff.args, c.cwd, shown)
        : await walkRefusal(c, moved, shown)),
    );
  }
  return refusals;
}

/** The Grep and Glob tools pass when their target is one file. */
async function toolRefusals(
  tool: "Grep" | "Glob",
  payload: unknown,
): Promise<Refusal[]> {
  const pattern = strAt(payload, "tool_input", "pattern") ?? "";
  let folder = startPath(payload);
  if (tool === "Glob") {
    const wildcard = pattern.search(/[*?[{]/u);
    if (wildcard === -1) return [];
    folder = resolve(
      folder,
      pattern.slice(0, pattern.lastIndexOf("/", wildcard) + 1),
    );
  }
  const project = await walkedProject([physicalPath(folder)]);
  const ask = `${tool === "Glob" ? "files" : "regex"} ${shellQuote(pattern)}`;
  return project === null ? [] : [{ shown: tool, project, ask }];
}

function startsIndex(command: string, cwd: string): boolean {
  const parsed = parseShell(command, cwd);
  if (parsed === undefined)
    return CCC_INDEX.test(command) || RR_INDEX_OVERRIDE.test(command);
  return parsed.commands.some((segment) => {
    const eff = effective(segment);
    return (
      eff !== undefined &&
      (segment.dynamic || !isCccActionHelp(eff)) &&
      isIndexStart(eff)
    );
  });
}

async function indexRefusal(command: string, cwd: string): Promise<string> {
  const target = (await registeredProject(cwd)) ?? cwd;
  return hasRrAcceptPlan(command, cwd)
    ? `search-route: agent use of rr index --accept-plan is denied for ${target}. Remove --accept-plan and make the admission plan pass first. Use rr index.`
    : `search-route: raw ccc index entry points are denied for ${target}. Use rr index; it runs the exclusion admission plan before ccc. To register an unregistered root, use rr index --init.`;
}

/** Without the router a single literal grep or rg passes, and says so; every other search stays denied. */
function routerMissing(
  command: string | undefined,
  cwd: string,
): { readonly reason: string } | undefined {
  const parsed = command === undefined ? undefined : parseShell(command, cwd);
  const only = parsed?.commands.length === 1 ? parsed.commands[0] : undefined;
  const name = only === undefined ? undefined : effective(only)?.name;
  if (only?.dynamic === false && (name === "grep" || name === "rg")) {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: `[dotfiles:search-route] Router unavailable or not executable at ${ROUTER}; allowing lexical search in degraded mode.`,
        },
      })}\n`,
    );
    return undefined;
  }
  return {
    reason: `search-route: router unavailable or not executable at ${ROUTER}; this search remains denied. Restore the router and retry.`,
  };
}

async function decidePayload(
  payload: unknown,
): Promise<{ readonly reason: string } | undefined> {
  if (payload === undefined) return failedClosed("invalid JSON payload");
  const tool = strAt(payload, "tool_name");
  if (tool !== "Grep" && tool !== "Glob" && tool !== "Bash") return undefined;
  const command = strAt(payload, "tool_input", "command") ?? "";
  const payloadCwd = strAt(payload, "cwd") ?? "";
  const cwd = payloadCwd === "" ? process.cwd() : payloadCwd;
  if (tool === "Bash" && startsIndex(command, cwd))
    return { reason: await indexRefusal(command, cwd) };

  // **A governed repo owns its own search policy.** See `governedRepo` above.
  if ((await governedRepo(startPath(payload))) !== null) return undefined;
  if (!cccIsAvailable()) return undefined;
  const refusals =
    tool === "Bash"
      ? await searchRefusals(command, cwd)
      : await toolRefusals(tool, payload);
  if (refusals.length === 0) return undefined;
  // Not there, not readable or not runnable: the refusal names the file and the repair for all three.
  const routerThere = await peek(
    access(ROUTER, constants.R_OK | constants.X_OK).then(() => true),
    false,
  );
  if (!routerThere) return routerMissing(command, cwd);
  const each = refusals.map(
    (r) =>
      `\`${r.shown}\` searches a folder of registered project ${r.project}. Use: ${ROUTER_COMMAND} ${r.ask} --project ${shellQuote(r.project)}`,
  );
  return {
    reason:
      `search-route: ${each.join("; ")}. Named files and output filters are free. ` +
      `Before claiming absence: ${ROUTER_COMMAND} absent -q '<p1>' -q '<p2>' -q '<p3>'.`,
  };
}

function failedClosed(error: string): { readonly reason: string } {
  return {
    reason:
      `search-route: hook error while classifying search (${error}) — failing closed. ` +
      `Fix agents/hooks/enforce-search-route.ts in dotfiles before retrying raw search. Rewrite: ${ROUTER_COMMAND} files '*'.`,
  };
}

/** Classify one hook payload and return the exact deny reason, or undefined for a silent allow. */
export async function decideSearchRoute(input: {
  readonly payload: unknown;
  readonly error?: string;
}): Promise<{ readonly reason: string } | undefined> {
  return input.error === undefined
    ? decidePayload(input.payload)
    : failedClosed(input.error);
}
