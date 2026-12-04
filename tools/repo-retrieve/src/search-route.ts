// PreToolUse gate (matcher: Grep|Bash) — ban UNCLASSIFIED direct search in an operational
// ccc-registered project. The ban is on raw search surfaces (including direct ccc search/grep)
// and obvious general-purpose-runtime reimplementations, not on rg or ccc as engines: the router
// invokes them only after the caller declares the query shape.
//
// FAIL CLOSED on hook errors. Outside a registered project, or when ccc is unavailable, stay
// silent: lexical search remains the only available local backend.
//
// VENDOR-NEUTRAL since 2026-10-01 (agents/hooks/hooks.toml → Claude Code AND Codex): it was
// registered for Claude only, so a Codex session searched raw in the same repos. Codex sends its
// shell calls as tool_name "Bash" + tool_input.command (lib.ts) and has no Grep tool, so the Bash
// branch is the whole gate there.

import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bashCwd } from "@dotfiles/shared/src/bash-cwd.ts";
import { findExe } from "@dotfiles/shared/src/find-executable.ts";
import { strAt } from "@dotfiles/shared/src/shape.ts";
import {
  coordinatorPath,
  insidePath,
  physicalPath,
  readPath,
  shellQuote,
} from "@dotfiles/shared/src/read-path.ts";
import {
  type ParsedShell,
  type ShellCommand,
  effective,
  parseShell,
} from "@dotfiles/shared/src/shell-syntax.ts";

const GREP_SEARCH =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(?:(?:sudo|command|time|nice)\s+|(?:\S*\/)?env(?:\s+[A-Za-z_]\w*=\S+)*\s+|timeout(?:\s+--\S+)*\s+\S+\s+)*(?:\S*\/)?(grep|egrep|fgrep|rg|ripgrep|ag|ack|ugrep)\b/u;
const GIT_GREP =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+grep\b/u;
const CCC_SEARCH =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(?:(?:sudo|command|time|nice)\s+|(?:\S*\/)?env(?:\s+[A-Za-z_]\w*=\S+)*\s+|timeout(?:\s+--\S+)*\s+\S+\s+)*(?:\S*\/)?ccc\s+(search|grep|index|init|mcp)\b/u;
const CCC_INDEX_WRAPPER =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(?:uvx|uv|bunx|npx)\b[^|;&]*\b(?:ccc|cocoindex-code)\s+(?:index|init|mcp)\b|(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(?:\S*\/)?python(?:3(?:\.\d+)?)?\b[^|;&]*\s-m\s+cocoindex_code(?:\.cli\s+(?:index|init|mcp))?\b/u;
const CCC_INDEX_ACTIONS = new Set(["index", "init", "mcp"]);
const PACKAGE_RUNNERS = new Set(["uvx", "uv", "bunx", "npx"]);
const RR_INDEX_OVERRIDE =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(?:(?:sudo|command|time|nice)\s+|(?:\S*\/)?env(?:\s+[A-Za-z_]\w*=\S+)*\s+|timeout(?:\s+--\S+)*\s+\S+\s+)*(?:rr|repo-retrieve)\s+index\b[^|;&]*--accept-plan(?:=\S+)?/u;
const FILE_ENUMERATION =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(sudo\s+|command\s+|time\s+)*(?:\S*\/)?(fd|fdfind|tree)\b|(^|[|;&(]|&&|\|\|)\s*(sudo\s+)*(?:\S*\/)?find\b/u;
const XARGS_SEARCH =
  /(^|[|;&(]|&&|\|\|)\s*xargs\b[^|;&]*(?:\S*\/)?(grep|egrep|fgrep|rg|ripgrep|ag|ack|ugrep)\b/u;
const NESTED_SHELL_SEARCH =
  /\b(?:ba|z|da)?sh\s+-c\s+(?:"[^"\n]*\b(?:grep|rg|ccc\s+(?:search|grep))\b|'[^'\n]*\b(?:grep|rg|ccc\s+(?:search|grep))\b)/u;
const INLINE_RUNTIME =
  /(^|[|;&(]|&&|\|\||\bthen\b|\bdo\b)\s*(?:uv\s+run(?:\s+--[^\s]+(?:=\S+)?)*\s+)?(?:\S*\/)?(python(?:3(?:\.\d+)?)?|node|bun|ruby|perl)\b[^|;&]*(?:\s-(?:c|e)\b|\s-\s*(?:$|<<)|<<)/u;
const FILE_SCAN_PRIMITIVE =
  /\b(?:os\.(?:walk|scandir|listdir)|Path\s*\([^)]*\)\.(?:r?glob)|glob\.(?:i?glob)|(?:readdir|readdirSync|opendir|opendirSync)\s*\(|Bun\.Glob|(?:fast-)?glob(?:Sync)?\s*\()/u;
// A single grep/rg over an already classified router stream is display filtering, not a
// second repository search. The accepted shape, every part optional except the router and the
// filter:
//   [cd <dir> &&] <router> <route> <args> [2>&1 | 2>/dev/null] | grep|rg [-F -i -v -w -n …] (-e PAT | -- PAT) [| head|tail [-n N | -N]]
// One pattern and NO file operand (the filter reads the router's stream, never the tree); no
// substitution, no other redirection, no further stage. A trailing head/tail only shortens what is
// shown. Widened 2026-10-01 (evaluation report): the deny message recommended this form while the
// gate rejected `2>&1`, `-e`, and `| head` — three denials in one day for following the advice.
const ROUTER_INVOCATION = String.raw`(?:rr|repo-retrieve|bun\s+(?:~\/\.claude\/hooks\/repo-retrieve\.ts|\/[^\s|;&]+\/repo-retrieve\.ts))`;
// A literal backtick for the String.raw patterns below: `\`` would reach the RegExp as an
// escaped backtick, which the u flag rejects (the hook then fails to load and denies everything).
const BT = "`";
const FILTER_PATTERN = String.raw`(?:'[^'\n]*'|"[^"${BT}$\n]*"|[^\s|;&<>${BT}$'"-][^\s|;&<>${BT}$'"]*)`;
const ROUTED_STREAM_FILTER = new RegExp(
  String.raw`^\s*(?:cd\s+(?:'[^'\n]*'|"[^"${BT}$\n]*"|[^\s;&|${BT}$]+)\s*&&\s*)?` +
    ROUTER_INVOCATION +
    String.raw`\s+(?:about|absent|text|regex|files|shape|exists|concept|battery|literal|exhaustive|structural|definition)\b[^|;&\n${BT}$<>]*` +
    String.raw`(?:\s2>(?:&1|\/dev\/null))?\s*` +
    String.raw`\|\s*(?:grep|rg)(?:\s+-[Fivwnc]+)*\s+(?:--|-e)\s+` +
    FILTER_PATTERN +
    String.raw`(?:\s*\|\s*(?:head|tail)(?:\s+-n\s*\d+|\s+-\d+)?)?\s*$`,
  "u",
);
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
    return Promise.all([realpath(onPath), realpath(ROUTER)]).then(
      (paths) => paths[0] === paths[1],
      () => false,
    );
  };
  if (await isThisRouter("rr")) return "rr";
  if (await isThisRouter("repo-retrieve")) return "repo-retrieve";
  return `bun ${ROUTER}`;
})();

const SEARCH_PROGRAMS = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ripgrep",
  "ag",
  "ack",
  "ugrep",
]);
const ENUMERATORS = new Set(["fd", "fdfind", "tree", "find"]);
const RUNTIMES = /^(?:python(?:3(?:\.\d+)?)?|node|bun|ruby|perl)$/u;
const ROUTES = new Set([
  "about",
  "absent",
  "text",
  "regex",
  "files",
  "shape",
  "exists",
  "concept",
  "battery",
  "literal",
  "exhaustive",
  "structural",
  "definition",
]);

// A grep/rg command on a pipe is a display filter when its pipeline starts with a non-search
// producer and no stage reads repository files. Keep the pipeline shape explicit: one producer,
// then stdin-only filters/shorteners. This accepts agx/journalctl/jj/test output while refusing
// `cat file | grep`, recursive listing, xargs, and another repository search.
function isStreamFilter(c: ShellCommand): boolean {
  const eff = effective(c);
  const readsPatternFile =
    eff?.args.some(
      (arg) =>
        arg === "-f" ||
        arg === "--file" ||
        arg.startsWith("--file=") ||
        (arg.startsWith("-f") && arg.length > 2),
    ) ?? false;
  return (
    eff !== undefined &&
    (eff.name === "grep" || eff.name === "rg") &&
    c.sep === "|" &&
    !c.dynamic &&
    c.heredocs.length === 0 &&
    c.redirects.length === 0 &&
    !readsPatternFile &&
    searchOperands(c, true).length === 0
  );
}

function isRouterProducer(c: ShellCommand): boolean {
  const eff = effective(c);
  if (eff === undefined) return false;
  if (
    (eff.name === "rr" || eff.name === "repo-retrieve") &&
    ROUTES.has(eff.args[0] ?? "")
  )
    return true;
  return (
    c.words[0] === "bun" &&
    /(?:^~\/\.claude\/hooks|^\/.*)\/repo-retrieve\.ts$/u.test(
      c.words[1] ?? "",
    ) &&
    ROUTES.has(c.words[2] ?? "")
  );
}

async function readsRegisteredProjectFile(
  c: ShellCommand,
  name: string,
): Promise<boolean> {
  const eff = effective(c);
  if (eff === undefined) return true;
  const args = eff.args;
  let operands: string[] = [];
  if (name === "cat" || name === "bat") {
    operands = args.filter((arg) => arg === "-" || !arg.startsWith("-"));
  } else if (name === "sed" || name === "awk") {
    const positional = args.filter((arg) => !arg.startsWith("-"));
    operands = positional.slice(1);
    operands = operands.filter((arg) => arg !== "-" && !arg.includes("="));
  }
  for (const operand of operands) {
    if (operand === "-") return false;
    const target = operandPath(operand, c);
    if (
      !target.resolved ||
      (await registeredProject(physicalPath(target.path))) !== null ||
      (await globReadsProject(operand, target.path))
    )
      return true;
  }
  return false;
}

// Resolve only literal assignments from this command list. Shell mutators invalidate the
// remembered values; unknown expansions stay dynamic and are never taken from hook environment.
function resolveLocalOperands(parsed: ParsedShell): ParsedShell {
  const values = new Map<string, string>();
  const patterns = new Set<string>();
  const shadowed = new Set<string>();
  const commands = parsed.commands.map((c) => {
    if (c.nested) return c;
    const assignments = [...c.assignments];
    if (c.words.length === 1 && /^[A-Za-z_]\w*=/u.test(c.words[0] ?? ""))
      assignments.push(c.rawWords[0] ?? "");
    for (const assignment of assignments) {
      const name = /^([A-Za-z_]\w*)=/u.exec(assignment)?.[1];
      if (name === undefined) continue;
      values.delete(name);
      patterns.delete(name);
      shadowed.add(name);
      const literal =
        /^[A-Za-z_]\w*=(?:'([^'$\u0060]*)'|"([^"$\u0060]*)"|(\/[^\s$\u0060*?"']*))$/u.exec(
          assignment,
        );
      const value = literal?.[1] ?? literal?.[2] ?? literal?.[3];
      if (
        value !== undefined &&
        isAbsolute(value) &&
        !/[*?\\]/u.test(value) &&
        !value.includes("[") &&
        !value.includes("]") &&
        ["", ";"].includes(c.sep)
      )
        values.set(name, value);
    }
    const name = c.words[0];
    if (c.header && c.leading.includes("for") && name !== undefined) {
      values.delete(name);
      patterns.delete(name);
      if (
        c.words[1] === "in" &&
        c.rawWords.slice(2).every((word) => !/[$\u0060]/u.test(word))
      )
        patterns.add(name);
    }
    if (
      [
        "eval",
        "source",
        ".",
        "read",
        "unset",
        "export",
        "declare",
        "typeset",
        "let",
      ].includes(c.words[0] ?? "")
    ) {
      values.clear();
      patterns.clear();
    }
    const words = [...c.words];
    const rawWords = [...c.rawWords];
    for (let i = 1; i < words.length; i++) {
      const raw = rawWords[i] ?? "";
      const match =
        /^(?:"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))"|\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))(\/[^$\u0060]*)?)$/u.exec(
          raw,
        );
      const variable = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];
      if (variable === undefined) continue;
      const value = values.get(variable);
      if (value !== undefined) {
        words[i] = value + (match?.[5] ?? "");
        rawWords[i] = words[i] ?? "";
      } else if (
        patterns.has(variable) &&
        i > 0 &&
        ["-e", "--regexp"].includes(words[i - 1] ?? "")
      ) {
        words[i] = "literal-loop-pattern";
        rawWords[i] = "literal-loop-pattern";
      } else if (shadowed.has(variable)) {
        words[i] = "$(unresolved)";
        rawWords[i] = "$(unresolved)";
      }
    }
    const dynamic =
      rawWords.some((word) => /[$\u0060]/u.test(word)) ||
      c.redirects.some((r) => /[$\u0060]/u.test(r.target));
    return { ...c, words, rawWords, dynamic: c.dynamic && dynamic };
  });
  return { ...parsed, commands };
}

// A glob is classified by its physical, fixed directory prefix. Traversal after a
// wildcard is ambiguous and remains unresolved.
function operandPath(
  operand: string,
  c: ShellCommand,
): { path: string; resolved: boolean } {
  if (operand.includes("$(") || operand.includes("`"))
    return { path: physicalPath(c.cwd), resolved: false };
  const wildcard = operand.search(/[*?[]/u);
  if (wildcard < 0) return readPath(operand, c);
  if (operand.slice(wildcard).includes("/"))
    return { path: physicalPath(c.cwd), resolved: false };
  const prefix = operand.slice(0, wildcard);
  if (!isAbsolute(prefix) || /[$\u0060]/u.test(prefix))
    return readPath(operand, c);
  return {
    path: physicalPath(prefix.endsWith("/") ? prefix : dirname(prefix)),
    resolved: true,
  };
}

// A match can be a symlink into a registered project even if its directory is outside.
async function globReadsProject(
  operand: string,
  directory: string,
): Promise<boolean> {
  if (!/[*?[]/u.test(operand)) return false;
  const pattern = operand.slice(operand.lastIndexOf("/") + 1);
  const entries = await readdir(directory).catch(() => []);
  for (const entry of entries) {
    if (
      new Bun.Glob(pattern).match(entry) &&
      (await registeredProject(physicalPath(join(directory, entry)))) !== null
    )
      return true;
  }
  return false;
}

async function allowedFilterStages(
  parsed: ParsedShell,
  command: string,
): Promise<Set<ShellCommand>> {
  const top = parsed.commands.filter((c) => !c.nested);
  const allowed = new Set<ShellCommand>();
  for (let start = 0; start < top.length;) {
    let end = start + 1;
    while (top[end]?.sep === "|") end++;
    const pipeline = top.slice(start, end);
    const producer = pipeline[0];
    if (
      producer !== undefined &&
      pipeline.length > 1 &&
      (await isAllowedStreamFilterPipeline(
        [producer, ...pipeline.slice(1)],
        command,
      ))
    )
      pipeline.forEach((stage) => {
        allowed.add(stage);
      });
    start = end;
  }
  return allowed;
}

async function isAllowedPipeProducer(
  c: ShellCommand,
  command: string,
): Promise<boolean> {
  const eff = effective(c);
  // Literal assignments and simple variable references do not make command words dynamic.
  const assignmentPrefix =
    c.assignments.length > 0 &&
    c.assignments.every((assignment) =>
      /^[A-Za-z_]\w*=(?:[\w/.:+-]|\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}))*$/u.test(
        assignment,
      ),
    ) &&
    c.rawWords.every((word) => !/[$`]/u.test(word));
  if (
    eff === undefined ||
    (c.dynamic && !assignmentPrefix) ||
    c.heredocs.length > 0 ||
    c.redirects.some(
      (redirect) =>
        !(redirect.op === "2>&" && redirect.target === "1") &&
        !(redirect.op === "2>" && redirect.target === "/dev/null"),
    ) ||
    SEARCH_PROGRAMS.has(eff.name) ||
    ENUMERATORS.has(eff.name) ||
    (eff.name === "ls" &&
      eff.args.some((arg) => arg === "--recursive" || /^-[^-]*R/u.test(arg))) ||
    eff.name === "xargs" ||
    (RUNTIMES.test(eff.name) &&
      (eff.args.some((arg) => /^-[ce]/u.test(arg)) ||
        eff.args.includes("-"))) ||
    (commandSearches(c, command) && !isRouterProducer(c))
  )
    return false;
  if (["cat", "bat", "sed", "awk"].includes(eff.name))
    return !(await readsRegisteredProjectFile(c, eff.name));
  return true;
}

function optionOnlyArgs(
  args: string[],
  valueOptions: ReadonlySet<string>,
  attachedPrefixes: readonly string[] = [],
  positionalLimit = 0,
): boolean {
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-") continue;
    if (arg === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (valueOptions.has(arg) && args[i + 1] === undefined) return false;
    if (valueOptions.has(arg)) {
      i++;
      continue;
    }
    if (/^--[^=]+=./u.test(arg)) continue;
    if (arg.startsWith("--")) return false;
    if (
      arg.startsWith("-") &&
      attachedPrefixes.some(
        (prefix) => arg.startsWith(prefix) && arg.length > prefix.length,
      )
    )
      continue;
    if (arg.startsWith("-")) continue;
    positionalCount++;
  }
  return positionalCount <= positionalLimit;
}

function stdinSedArgs(args: string[]): boolean {
  let programs = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-f" || arg === "--file") return false;
    if ((arg === "-e" || arg === "--expression") && args[i + 1] === undefined)
      return false;
    if (arg === "-e" || arg === "--expression") {
      programs++;
      i++;
      continue;
    }
    if (
      [
        "-n",
        "-E",
        "-r",
        "-u",
        "--quiet",
        "--silent",
        "--regexp-extended",
      ].includes(arg)
    )
      continue;
    if (arg.startsWith("-") && arg !== "-") return false;
    if (arg !== "-") programs++;
  }
  return programs > 0;
}

function stdinAwkArgs(args: string[]): boolean {
  let programSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (["-f", "--file", "-i", "--include"].includes(arg)) return false;
    if (
      (arg === "-F" ||
        arg === "-v" ||
        arg === "--field-separator" ||
        arg === "--assign") &&
      args[i + 1] === undefined
    )
      return false;
    if (
      arg === "-F" ||
      arg === "-v" ||
      arg === "--field-separator" ||
      arg === "--assign"
    ) {
      i++;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") continue;
    if (arg === "-") continue;
    if (!programSeen) programSeen = true;
    else if (!arg.includes("=")) return false;
  }
  return programSeen;
}

function stdinJqArgs(args: string[]): boolean {
  let programSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (["--from-file", "--slurpfile", "--rawfile", "--libdir"].includes(arg))
      return false;
    if ((arg === "--arg" || arg === "--argjson") && args[i + 2] === undefined)
      return false;
    if (arg === "--arg" || arg === "--argjson") {
      i += 2;
      continue;
    }
    if (arg === "--indent" && args[i + 1] === undefined) return false;
    if (arg === "--indent") {
      i++;
      continue;
    }
    if (
      [
        "-r",
        "-c",
        "-e",
        "-s",
        "-R",
        "-n",
        "-M",
        "-S",
        "-C",
        "-a",
        "--raw-output",
        "--compact-output",
        "--exit-status",
        "--slurp",
        "--raw-input",
        "--null-input",
        "--monochrome-output",
        "--sort-keys",
        "--ascii-output",
        "--color-output",
        "--seq",
        "--stream",
      ].includes(arg)
    )
      continue;
    if (arg.startsWith("-") && arg !== "-") return false;
    if (arg === "-") continue;
    if (!programSeen) programSeen = true;
    else return false;
  }
  return programSeen;
}

function isStdinTextStage(c: ShellCommand): boolean {
  const eff = effective(c);
  if (
    eff === undefined ||
    c.sep !== "|" ||
    c.dynamic ||
    c.heredocs.length > 0 ||
    c.redirects.length > 0
  )
    return false;
  const { name, args } = eff;
  if (name === "head" || name === "tail")
    return optionOnlyArgs(args, new Set(["-n", "-c", "--lines", "--bytes"]), [
      "-n",
      "-c",
    ]);
  if (name === "cut")
    return optionOnlyArgs(
      args,
      new Set([
        "-b",
        "-c",
        "-d",
        "-f",
        "--bytes",
        "--characters",
        "--delimiter",
        "--fields",
        "--output-delimiter",
      ]),
      ["-b", "-c", "-d", "-f"],
    );
  if (name === "sort") {
    if (
      args.some(
        (arg) =>
          arg === "-o" ||
          arg.startsWith("-o") ||
          arg === "--output" ||
          arg.startsWith("--output="),
      )
    )
      return false;
    return optionOnlyArgs(
      args,
      new Set([
        "-k",
        "-t",
        "-S",
        "-T",
        "--key",
        "--field-separator",
        "--buffer-size",
        "--temporary-directory",
        "--parallel",
      ]),
      ["-k", "-t", "-S", "-T"],
    );
  }
  if (name === "uniq")
    return optionOnlyArgs(
      args,
      new Set([
        "-f",
        "-s",
        "-w",
        "--skip-fields",
        "--skip-chars",
        "--check-chars",
      ]),
      ["-f", "-s", "-w"],
    );
  if (name === "wc") return optionOnlyArgs(args, new Set(["--total"]));
  if (name === "tr") return true;
  if (name === "jq") return stdinJqArgs(args);
  if (name === "sed") return stdinSedArgs(args);
  if (name === "awk") return stdinAwkArgs(args);
  if (["cat", "bat"].includes(name))
    return !args.some((arg) => arg !== "-" && !arg.startsWith("-"));
  return false;
}

function isPipePassThrough(c: ShellCommand): boolean {
  return isStreamFilter(c) || isStdinTextStage(c);
}

async function isAllowedStreamFilterPipeline(
  commands: ShellCommand[],
  command: string,
): Promise<boolean> {
  const rest = [...commands];
  if (rest.length > 0 && rest[0]?.words[0] === "cd") {
    const cd = rest.shift();
    if (cd === undefined || cd.words.length !== 2 || cd.dynamic) return false;
    if (rest[0]?.sep !== "&&") return false;
  }
  if (rest.length < 2 || rest[0] === undefined) return false;
  if (!(await isAllowedPipeProducer(rest[0], command))) return false;
  if (rest.slice(1).some((stage) => !isPipePassThrough(stage))) return false;
  const filters = rest.slice(1).filter((stage) => isStreamFilter(stage));
  if (filters.length === 0) return false;
  // rr output takes the same stdin-only stages as any other producer (count, cut, sort): none of
  // them reads a repository file, and xargs or a file-operand grep is still not a pass-through.
  return true;
}

/** Every segment that makes the command a raw search, in order; empty when it is allowed. */
async function rawSearchSegments(
  parsed: ParsedShell,
  command: string,
): Promise<ShellCommand[]> {
  const allowed = await allowedFilterStages(parsed, command);
  const offenders: ShellCommand[] = [];
  for (const c of parsed.commands) {
    if (
      !allowed.has(c) &&
      commandSearches(c, command) &&
      !(await fileScopedSearch(c))
    )
      offenders.push(c);
  }
  return offenders;
}

async function rawSearchBySyntax(
  parsed: ParsedShell,
  command: string,
): Promise<boolean> {
  return (await rawSearchSegments(parsed, command)).length > 0;
}

// Why one segment was denied, and what to use instead; the rest of the command is not judged
// unless it is listed too.
function offenderReason(c: ShellCommand): string {
  const eff = effective(c);
  const name = eff?.name ?? c.words[0] ?? "";
  const shown = c.words.join(" ").slice(0, 160);
  if (c.dynamic)
    return `\`${shown}\`: an operand is not known before it runs ($var, $(…), backtick), so it may search the project; write the literal path`;
  if (
    (name === "grep" || name === "rg") &&
    searchOperands(c).length === 0 &&
    !(eff?.args.some(isRecursiveOption) ?? false)
  )
    return `\`${shown}\`: a stdin grep/rg passes only as the one filter right after a single producer command (not a second grep, not inside a loop or subshell); merge patterns into one grep (-e a -e b) or filter with awk`;
  if (SEARCH_PROGRAMS.has(name) || name === "xargs")
    return `\`${shown}\`: ${name} reads repository files itself; read a known file with the Read tool, or pipe rr output into one grep with no file operand`;
  if (ENUMERATORS.has(name))
    return `\`${shown}\`: ${name} enumerates repository files; use rr files '<glob>'`;
  return `\`${shown}\`: searches the project outside the router`;
}

/** The denied segments with reasons, or undefined when the command cannot be parsed. */
async function rawSearchBlame(
  command: string | undefined,
  cwd: string,
): Promise<string[] | undefined> {
  if (command === undefined || command === "") return undefined;
  const parsed = parseShell(command, cwd);
  if (parsed === undefined) return undefined;
  const offenders = await rawSearchSegments(
    resolveLocalOperands(parsed),
    command,
  );
  return offenders.map((c) => offenderReason(c));
}

function commandSearches(c: ShellCommand, command: string): boolean {
  const eff = effective(c);
  if (eff === undefined) return false;
  if (!c.dynamic && isCccActionHelp(eff)) return false;
  const { name, args } = eff;
  if (isIndexStart(eff)) return true;
  if (SEARCH_PROGRAMS.has(name) || ENUMERATORS.has(name)) return true;
  if (
    name === "ccc" &&
    (args[0] === "search" ||
      args[0] === "grep" ||
      CCC_INDEX_ACTIONS.has(args[0] ?? ""))
  )
    return true;
  // uvx launches ccc's console script without naming `ccc` as the shell command.
  // Match both `uvx ccc index` and `uvx --from cocoindex-code ccc index`.
  if (
    PACKAGE_RUNNERS.has(name) &&
    args.some(
      (arg, index) =>
        (arg === "ccc" || arg === "cocoindex-code") &&
        CCC_INDEX_ACTIONS.has(args[index + 1] ?? ""),
    )
  )
    return true;
  // The package's `python -m cocoindex_code` entry starts its MCP server; the
  // `cli` module spelling is also covered when an action follows it.
  if (
    RUNTIMES.test(name) &&
    args.some(
      (arg, index) =>
        arg === "-m" &&
        (args[index + 1] === "cocoindex_code" ||
          (args[index + 1] === "cocoindex_code.cli" &&
            CCC_INDEX_ACTIONS.has(args[index + 2] ?? ""))),
    )
  )
    return true;
  const gitArgs = args[0] === "-C" ? args.slice(2) : args;
  if (name === "git" && gitArgs[0] === "grep") return true;
  if (
    name === "xargs" &&
    args.some((a) => SEARCH_PROGRAMS.has(a.replace(/^.*\//u, "")))
  )
    return true;
  const inline =
    RUNTIMES.test(name) &&
    (args.some((a) => /^-[ce]/u.test(a)) ||
      args.includes("-") ||
      c.heredocs.length > 0);
  if (!inline) return false;
  const text =
    args.includes("-") && c.heredocs.length === 0
      ? command
      : [...args, ...c.heredocs].join("\n");
  return FILE_SCAN_PRIMITIVE.test(text);
}

/** One nonrecursive grep/rg over one named file, or over paths outside ccc roots, is not a repo search. */
async function fileScopedSearch(c: ShellCommand): Promise<boolean> {
  const eff = effective(c);
  if (eff === undefined || (eff.name !== "grep" && eff.name !== "rg"))
    return false;
  if (eff.args.some(isRecursiveOption)) return false;
  const operands = searchOperands(c);
  if (operands.length === 0) return false;
  const registered = await Promise.all(
    operands.map(async (operand) => {
      const target = operandPath(operand, c);
      if (!target.resolved) return null;
      if (await globReadsProject(operand, target.path)) return false;
      // One named regular file is a read of that file, not a search of the project.
      const namedFile =
        operands.length === 1 &&
        (await stat(target.path).then(
          (stats) => stats.isFile(),
          () => false,
        ));
      if (namedFile) return true;
      const project = await registeredProject(target.path);
      return project === null;
    }),
  );
  return registered.every((outside) => outside === true);
}

async function isRawSearch(
  command: string | undefined,
  cwd: string,
): Promise<boolean> {
  if (command === undefined || command === "") return false;
  const parsed = parseShell(command, cwd);
  if (parsed !== undefined)
    return rawSearchBySyntax(resolveLocalOperands(parsed), command);
  if (ROUTED_STREAM_FILTER.test(command)) return false;
  return (
    GREP_SEARCH.test(command) ||
    GIT_GREP.test(command) ||
    CCC_SEARCH.test(command) ||
    CCC_INDEX_WRAPPER.test(command) ||
    RR_INDEX_OVERRIDE.test(command) ||
    FILE_ENUMERATION.test(command) ||
    XARGS_SEARCH.test(command) ||
    NESTED_SHELL_SEARCH.test(command) ||
    (INLINE_RUNTIME.test(command) && FILE_SCAN_PRIMITIVE.test(command))
  );
}

function hasIndexStart(command: string | undefined, cwd: string): boolean {
  if (command === undefined || command === "") return false;
  const parsed = parseShell(command, cwd);
  if (parsed !== undefined)
    return parsed.commands.some((segment) => {
      const eff = effective(segment);
      return (
        eff !== undefined &&
        (segment.dynamic || !isCccActionHelp(eff)) &&
        isIndexStart(eff)
      );
    });
  return (
    CCC_INDEX_WRAPPER.test(command) ||
    (CCC_SEARCH.test(command) && /\b(?:index|init|mcp)\b/u.test(command)) ||
    RR_INDEX_OVERRIDE.test(command)
  );
}

function startPath(payload: unknown): string {
  if (strAt(payload, "tool_name") === "Bash") return bashCwd(payload);

  const payloadCwd = strAt(payload, "cwd");
  const cwd =
    payloadCwd !== undefined && payloadCwd !== "" ? payloadCwd : process.cwd();
  const raw = strAt(payload, "tool_input", "path");
  if (raw === undefined || raw === "") return cwd;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}

const GREP_VALUE_OPTIONS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-m",
  "-A",
  "-B",
  "-C",
  "-g",
  "-t",
  "-T",
  "-M",
  "-j",
  "-d",
  "-D",
  "--max-count",
  "--glob",
  "--type",
  "--type-not",
  "--max-columns",
  "--threads",
  "--after-context",
  "--before-context",
  "--context",
  "--devices",
  "--directories",
  "--include",
  "--exclude",
  "--exclude-from",
  "--exclude-dir",
  "--color",
  "--colour",
  "--binary-files",
  "--label",
]);

function optionValue(args: string[], index: number): number {
  const arg = args[index] ?? "";
  if (GREP_VALUE_OPTIONS.has(arg)) return 1;
  if (/^--[^=]+=./u.test(arg)) return 0;
  if (/^-(?:e|f).+/u.test(arg)) return 0;
  return 0;
}

function isRecursiveOption(arg: string): boolean {
  return (
    arg === "--recursive" ||
    arg === "--dereference-recursive" ||
    arg === "-r" ||
    arg === "-R" ||
    (/[rR]/u.test(arg) && /^-[^-]/u.test(arg))
  );
}

/** File/directory operands searched by one parsed search command; empty means stdin. */
function searchOperands(c: ShellCommand, pipedInput = false): string[] {
  const eff = effective(c);
  if (eff === undefined) return [];
  const { name } = eff;
  let args = eff.args;
  if (name === "git") {
    if (args[0] === "-C") args = args.slice(2);
    return [c.cwd]; // git grep searches the worktree when no pathspec is given
  }
  if (name === "ccc" || name === "xargs" || RUNTIMES.test(name)) return [c.cwd];
  if (ENUMERATORS.has(name)) {
    if (name === "find") {
      const firstPredicate = args.findIndex((arg) =>
        /^(?:!|\(|-name|-iname|-path|-ipath|-type|-size|-mtime|-newer|-print|-exec|-delete|-maxdepth|-mindepth)$/u.test(
          arg,
        ),
      );
      const paths =
        firstPredicate === -1 ? args : args.slice(0, firstPredicate);
      const targets = paths.filter((arg) => arg !== "" && !arg.startsWith("-"));
      return targets.length > 0 ? targets : [c.cwd];
    }
    if (name === "fd" || name === "fdfind") {
      const positionals = args.filter((arg) => !arg.startsWith("-"));
      return positionals.length > 1 ? positionals.slice(1) : [c.cwd];
    }
    const paths = args.filter((arg) => !arg.startsWith("-"));
    return paths.length > 0 ? paths : [c.cwd];
  }
  if (!SEARCH_PROGRAMS.has(name)) return [c.cwd];

  let patternSeen = false;
  let endOptions = false;
  const paths: string[] = [];
  let recursive = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!endOptions && arg === "--") {
      endOptions = true;
      continue;
    }
    if (!endOptions && arg.startsWith("-") && arg !== "-") {
      recursive = recursive || isRecursiveOption(arg);
      patternSeen =
        patternSeen ||
        arg === "-e" ||
        arg === "--regexp" ||
        arg === "-f" ||
        arg === "--file" ||
        /^-(?:e|f).+/u.test(arg) ||
        /^--(?:regexp|file)=/u.test(arg);
      const skip = optionValue(args, i);
      i += skip;
      continue;
    }
    if (arg === "-") continue;
    if (!patternSeen) patternSeen = true;
    else paths.push(arg);
  }
  const redirectedInput = c.redirects
    .filter((redirect) => redirect.op.startsWith("<") && redirect.target !== "")
    .map((redirect) => redirect.target);
  if (paths.length > 0 || redirectedInput.length > 0)
    return [...paths, ...redirectedInput];
  return recursive ||
    (!pipedInput && name !== "grep" && name !== "egrep" && name !== "fgrep")
    ? [c.cwd]
    : [];
}

async function searchTargets(payload: unknown): Promise<string[]> {
  if (strAt(payload, "tool_name") === "Grep") return [startPath(payload)];
  const command = strAt(payload, "tool_input", "command") ?? "";
  let cwd = strAt(payload, "cwd") ?? process.cwd();
  if (cwd === "") cwd = process.cwd();
  const syntax = parseShell(command, cwd);
  if (syntax === undefined) return [startPath(payload)];
  const parsed = resolveLocalOperands(syntax);
  const allowed = await allowedFilterStages(parsed, command);
  const targets: string[] = [];
  for (const c of parsed.commands) {
    if (allowed.has(c) || !commandSearches(c, command)) continue;
    if (await fileScopedSearch(c)) continue;
    const eff = effective(c);
    // An unapproved grep stage with no explicit file operand is still part of a search pipeline:
    // its producer may be reading the registered tree. Attribute that search to the project cwd
    // so an unsafe producer cannot make the filter disappear as an empty stdin target.
    if (
      eff !== undefined &&
      SEARCH_PROGRAMS.has(eff.name) &&
      c.sep === "|" &&
      searchOperands(c).length === 0
    ) {
      targets.push(physicalPath(c.cwd));
      continue;
    }
    const root = await registeredProject(c.cwd);
    const spellings = searchOperands(c);
    const operands = spellings.map((operand) => operandPath(operand, c));
    if (
      (
        await Promise.all(
          spellings.map((operand, i) =>
            globReadsProject(operand, operands[i]?.path ?? c.cwd),
          ),
        )
      ).some(Boolean)
    ) {
      targets.push(physicalPath(c.cwd));
      continue;
    }
    const unresolved = operands.some(
      (target) => !target.resolved && !coordinatorPath(target.path),
    );
    if (unresolved) {
      targets.push(physicalPath(c.cwd));
      continue;
    }
    targets.push(
      ...operands
        .filter(
          (target) =>
            root === null || insidePath(target.path, physicalPath(root)),
        )
        .map((target) => target.path),
    );
  }
  // A malformed router/filter pipeline is still a repository search attempt. Only the one
  // explicitly accepted stream-filter shape above is exempt; preserve the gate for other forms.
  const hasRouter = parsed.commands.some((c) => {
    const eff = effective(c);
    return (
      eff !== undefined && (eff.name === "rr" || eff.name === "repo-retrieve")
    );
  });
  const unroutedFilter = parsed.commands.some(
    (c) =>
      !allowed.has(c) &&
      commandSearches(c, command) &&
      searchOperands(c).length === 0,
  );
  return targets.length === 0 && hasRouter && unroutedFilter
    ? [resolve(cwd)]
    : targets;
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
  const st = await stat(start).then(
    (value) => value,
    () => null,
  );
  let current = start;
  if (st !== null && !st.isDirectory()) current = dirname(start);
  current = resolve(current);
  while (true) {
    if (
      await access(join(current, ...marker)).then(
        () => true,
        () => false,
      )
    )
      return current;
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

/** Concrete repair for the observed query, rather than a menu of placeholder commands. */
function searchPattern(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-e" || arg === "--regexp" || arg === "--") return args[i + 1];
    if (arg.startsWith("--regexp=")) return arg.slice(9);
    if (/^-e.+/u.test(arg)) return arg.slice(2);
    if (arg.startsWith("-")) i += optionValue(args, i);
    else return arg;
  }
  return undefined;
}

async function rewrittenSearch(
  payload: unknown,
  project?: string,
): Promise<string> {
  const command = strAt(payload, "tool_input", "command") ?? "";
  const parsed = parseShell(command, strAt(payload, "cwd") ?? process.cwd());
  let c: ShellCommand | undefined;
  for (const segment of parsed?.commands ?? []) {
    if (
      commandSearches(segment, command) &&
      !(await fileScopedSearch(segment))
    ) {
      c = segment;
      break;
    }
  }
  const eff = c === undefined ? undefined : effective(c);
  const scope =
    project === undefined ? "" : ` --project ${shellQuote(project)}`;
  if (eff !== undefined && isIndexStart(eff)) return "rr index";
  if (eff !== undefined && ENUMERATORS.has(eff.name))
    return `${ROUTER_COMMAND} files '*'${scope}`;
  let query = strAt(payload, "tool_input", "pattern");
  if (eff !== undefined && SEARCH_PROGRAMS.has(eff.name))
    query = searchPattern(eff.args);
  return `${ROUTER_COMMAND} regex ${shellQuote(query ?? command)}${scope}`;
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

function unresolvedOperands(
  command: string | undefined,
  cwd: string,
): string[] {
  const syntax = command === undefined ? undefined : parseShell(command, cwd);
  if (syntax === undefined) return [];
  const normalized = resolveLocalOperands(syntax);
  return normalized.commands.flatMap((segment, i) => {
    const original = syntax.commands[i];
    if (original === undefined) return [];
    const eff = effective(segment);
    let operands: string[] = [];
    if (commandSearches(segment, command ?? ""))
      operands = searchOperands(segment);
    else if (eff?.name === "cat")
      operands = eff.args.filter((arg) => !arg.startsWith("-"));
    return operands
      .filter((operand) => !operandPath(operand, segment).resolved)
      .map(
        (operand) =>
          original.rawWords[segment.words.indexOf(operand)] ?? operand,
      );
  });
}

async function decidePayload(
  payload: unknown,
): Promise<{ readonly reason: string } | undefined> {
  if (payload === undefined)
    return {
      reason:
        "search-route: hook error while classifying search (invalid JSON payload) — failing closed. " +
        `Fix agents/hooks/enforce-search-route.ts in dotfiles before retrying raw search. Rewrite: ${ROUTER_COMMAND} files '*'.`,
    };
  const tool = strAt(payload, "tool_name");
  if (tool !== "Grep" && tool !== "Bash") return undefined;
  const command = strAt(payload, "tool_input", "command");
  const cwd = strAt(payload, "cwd") ?? process.cwd();
  const indexStart = tool === "Bash" && hasIndexStart(command, cwd);

  if (tool === "Bash" && !indexStart && !(await isRawSearch(command, cwd))) {
    return undefined;
  }

  // **A governed repo owns its own search policy.** See `governedRepo` above — one act, one
  // authoritative judgment. This is checked before the ccc registration so a repo that is both
  // governed and ccc-registered falls to its own gate.
  const governed = await governedRepo(startPath(payload));
  if (!indexStart && governed !== null && governed !== "") return undefined;

  if (!indexStart && !cccIsAvailable()) return undefined;
  let project: string | null = null;
  for (const target of await searchTargets(payload)) {
    const candidate = await registeredProject(target);
    if (candidate !== null) {
      project = candidate;
      break;
    }
  }
  if (project === null && !indexStart) return undefined;
  const target = project ?? startPath(payload);

  if (
    !(await access(ROUTER, constants.R_OK | constants.X_OK).then(
      () => true,
      () => false,
    ))
  ) {
    // The adapter treats returned verdicts as denials. Emit a non-decision context only for
    // a single, statically classified lexical command; other search surfaces remain denied.
    const parsed = command === undefined ? undefined : parseShell(command, cwd);
    const segment =
      parsed?.commands.length === 1 ? parsed.commands[0] : undefined;
    const eff = segment === undefined ? undefined : effective(segment);
    if (
      !indexStart &&
      tool === "Bash" &&
      segment !== undefined &&
      !segment.dynamic &&
      eff !== undefined &&
      (eff.name === "grep" || eff.name === "rg")
    ) {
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

  // SINGLE-AXIS: isRawSearch() is one boolean over alternative surfaces, not independent checks —
  // whichever surface matched, the caller owes the same single fix (declare a query shape).
  if (indexStart) {
    const override = hasRrAcceptPlan(command, cwd);
    return {
      reason: override
        ? `search-route: agent use of rr index --accept-plan is denied for ${target}. Remove --accept-plan and make the admission plan pass first. Use rr index.`
        : `search-route: raw ccc index entry points are denied for ${target}. Use rr index; it runs the exclusion admission plan before ccc. To register an unregistered root, use rr index --init.`,
    };
  }
  const unresolved = unresolvedOperands(command, cwd);
  const blame =
    tool === "Bash" ? ((await rawSearchBlame(command, cwd)) ?? []) : [];
  const parts = blame.length === 1 ? "part" : "parts";
  return {
    reason:
      (blame.length === 0
        ? ""
        : `Denied ${parts} (every other segment passed): ${blame.join("; ")}. `) +
      (unresolved.length > 0
        ? `Unresolved operand: ${unresolved.join(", ")}. `
        : "") +
      `search-route: raw ${tool} search is disabled in operational ccc project ${target}. ` +
      `Rewrite: ${await rewrittenSearch(payload, target)}. ` +
      `Declare the query shape through ${ROUTER_COMMAND}: ` +
      `${ROUTER_COMMAND} text '<exact text>'; ` +
      `${ROUTER_COMMAND} regex '<regex>'; ` +
      `${ROUTER_COMMAND} files '<glob>'; ` +
      `${ROUTER_COMMAND} about '<meaning, JA or EN>'; ` +
      `${ROUTER_COMMAND} absent -q '<p1>' -q '<p2>' -q '<p3>' (before claiming something does not exist); ` +
      `${ROUTER_COMMAND} exists '<what it does>' (before writing a new function); ` +
      `${ROUTER_COMMAND} shape '<code pattern by example>'. ` +
      `To filter displayed router output, pipe it to ONE grep/rg with one pattern (-e PAT or -- PAT) ` +
      `and no file operand, optionally followed by one head/tail, e.g. ` +
      `${ROUTER_COMMAND} text '<text>' 2>&1 | grep -F -e '<filter>' | head; ` +
      `filtered output is never an absence check. ` +
      `Known-symbol definitions/references go to Serena. The router may choose rg; ` +
      `the forbidden act is unclassified search, not lexical search. This is a policy ` +
      `boundary: do not bypass it with Python, Node, shell loops, or another tool. ` +
      `For first registration and gated indexing of a new root, see ` +
      `tools/repo-retrieve/README.md#bringing-a-new-root-into-retrieval.`,
  };
}

/** Classify one hook payload and return the exact deny reason, or undefined for a silent allow. */
export async function decideSearchRoute(input: {
  readonly payload: unknown;
  readonly error?: string;
}): Promise<{ readonly reason: string } | undefined> {
  if (input.error !== undefined)
    return {
      reason:
        `search-route: hook error while classifying search ` +
        `(${input.error}) — failing closed. ` +
        `Fix agents/hooks/enforce-search-route.ts in dotfiles before retrying raw search. Rewrite: ${ROUTER_COMMAND} files '*'.`,
    };
  return decidePayload(input.payload);
}
