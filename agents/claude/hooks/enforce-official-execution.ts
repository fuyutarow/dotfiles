// PreToolUse gate (matcher: Bash) — in an example-research working copy, julia runs only TRACKED code.
//
// Owner, 2026-10-08: 「scratch の利用禁止を形式的に実現してください」. That day every measured
// number came from throwaway julia scripts in a scratchpad that called runner internals or
// reimplemented arenas; none went through launcher/launch.ts, none was an example-records run or a
// leaderboard row. example-records's own hook only classifies WRITES
// into research_record/, so nothing stood between a scratch script and a reported number.
//
// An example-research working copy is any directory whose root holds launcher/launch.ts AND
// packages/ModelRegistry.jl or packages-2611/ModelRegistry.jl — the main checkout, a jj workspace, a git worktree
// (example-research-simplify). A command that executes julia is allowed only when its program file is a
// TRACKED file of such a working copy: present in the parent commit (@-) of a jj working copy, in
// HEAD of a git one. A MODIFIED tracked file passes (developers edit tests); an UNTRACKED new file
// does not — commit it first. Denied:
//   (a) a program file outside every example-research working copy (scratchpad, /tmp, $HOME/…, session
//       dirs) while `--project` points into one or the cwd is in one;
//   (b) `-e/-E/--eval/--print`, a program read from stdin or a heredoc, or a bare REPL, under the
//       same condition;
//   (c) an untracked program file inside a working copy (also when cwd and --project are outside).
// Allowed: `bun launcher/launch.ts …` (no julia here — it spawns it), tracked repo tests,
// `julia --version`/`--help`, and julia with no example-research project when the cwd is outside too.
//
// julia is found by the command it EXECUTES (shell-syntax.ts), through the wrappers an agent puts
// in front: env/timeout/nice/sudo/time/command (effective()), plus agent-resource-run … --,
// mise exec/x … --, setsid, taskset, systemd-run, ionice, stdbuf, nohup, and `bash -c STR`. A word
// that merely spells julia (`rr text julia`, `pgrep julia`) is an argument, not a launch.
//
// The program file is judged whether or not it exists YET: `cat > x.jl <<EOF … ; julia x.jl` is the
// scratch pattern itself, and the file does not exist when the hook runs. The tracked check is the
// only process this hook spawns (one `jj file list -r @-` or `git cat-file -e HEAD:path`, only when
// a julia program file sits inside a working copy); a command without the word julia costs nothing.
//
// LIMITS: scripts that call julia from inside (`bash run.sh`, `make`, `mise run <task>`, xargs) are
// not followed — a wrapper script is itself a file this gate never reads. A path or --project built
// from `$VAR` cannot be checked; inside an example-research context it is denied, outside it passes.
// FAIL CLOSED on hook errors (registered with run.sh --fail-closed).

import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { readonlyCommand } from "@dotfiles/shared/src/readonly-command.ts";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { strAt } from "@dotfiles/hooks/narrow.ts";
import {
  effective,
  parseShell,
  type ShellCommand,
} from "@dotfiles/hooks/shell-syntax.ts";
import { decidePre, findExe, readStdinJson } from "#hooks/lib.ts";
import { exists } from "@dotfiles/shared/src/files.ts";
import { expandHome } from "@dotfiles/shared/src/shell-text.ts";

const OFFICIAL_ROUTE =
  "scratch execution is banned in example-research: measure through " +
  "`mise exec -- bun launcher/launch.ts --rev <sealed sha> <arena> launcher/model_interface_runner.jl <params.toml> <manifest> <cause>`; " +
  "put diagnostics in a tracked, committed script.";

const MAX_DEPTH = 4;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const JULIA_NAME = /^julia(?:-[\d.]+)?$/u;
const JULIA_WORD = /(?:^|[\s;&|(`'"])(?:\S*\/)?julia(?:-[\d.]+)?(?=[\s'")]|$)/u;

// ---------------------------------------------------------------------------------------------
// example-research working copies

const rootOf = new Map<string, string | null>();

async function isWorkingCopyRoot(dir: string): Promise<boolean> {
  return (
    (await exists(join(dir, "launcher", "launch.ts"))) &&
    ((await exists(join(dir, "packages", "ModelRegistry.jl"))) ||
      // firedancer since generation 2611 keeps its packages under packages-2611/ (2026-11-17: notes/ and scratchpad
      // julia scripts ran unchecked there because only packages/ was recognized).
      (await exists(join(dir, "packages-2611", "ModelRegistry.jl"))))
  );
}

/** `p` with symlinks resolved as far as it exists (the rest is appended unresolved). */
async function realish(p: string): Promise<string> {
  let head = resolve(p);
  const tail: string[] = [];
  while (!(await exists(head)) && dirname(head) !== head) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return join((await exists(head)) ? await realpath(head) : head, ...tail);
}

/** The example-research working copy root containing `p`, or null. */
async function workingCopyOf(p: string): Promise<string | null> {
  let dir = await realish(p);
  const walked: string[] = [];
  for (;;) {
    const known = rootOf.get(dir);
    let found: string | null | undefined = known;
    if (found === undefined && (await isWorkingCopyRoot(dir))) found = dir;
    if (found === undefined && dirname(dir) === dir) found = null;
    if (found !== undefined) {
      return cacheWorkingCopy(dir, walked, found);
    }
    walked.push(dir);
    dir = dirname(dir);
  }
}

function cacheWorkingCopy(
  dir: string,
  walked: string[],
  found: string | null,
): string | null {
  for (const w of walked) rootOf.set(w, found);
  rootOf.set(dir, found);
  return found;
}

// ---------------------------------------------------------------------------------------------
// tracked check — the one process this hook may spawn

const EXE_DIRS = [
  join(homedir(), ".local", "bin"),
  join(homedir(), ".cargo", "bin"),
  "/home/linuxbrew/.linuxbrew/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
];
const trackedCache = new Map<string, boolean | undefined>();

/** Is `rel` in the parent commit (@-) of this jj working copy / in HEAD of this git one?
 *  undefined = could not tell (no vcs binary, vcs error). */
async function isTracked(
  root: string,
  rel: string,
): Promise<boolean | undefined> {
  const key = `${root}\0${rel}`;
  if (trackedCache.has(key)) return trackedCache.get(key);
  const answer = await askVcs(root, rel);
  trackedCache.set(key, answer);
  return answer;
}

async function askVcs(root: string, rel: string): Promise<boolean | undefined> {
  if (await exists(join(root, ".jj"))) {
    const jj = findExe("jj", EXE_DIRS);
    if (jj === null) return undefined;
    const invocation = readonlyCommand(
      [
        jj,
        "--ignore-working-copy",
        "--at-operation=@",
        "--no-pager",
        "--color=never",
        "file",
        "list",
        "-r",
        "@-",
        `root-file:${JSON.stringify(rel)}`,
      ],
      root,
    );
    const r = await runVcs(invocation.cmd, root, invocation.env);
    if (r === undefined || r.status !== 0) return undefined;
    return r.stdout.trim() !== "";
  }
  if (await exists(join(root, ".git"))) {
    const git = findExe("git", EXE_DIRS);
    if (git === null) return undefined;
    const invocation = readonlyCommand(
      [git, "--no-optional-locks", "cat-file", "-e", `HEAD:${rel}`],
      root,
    );
    const r = await runVcs(invocation.cmd, root, invocation.env);
    if (r === undefined) return undefined;
    // 0 = in HEAD; 128 = path (or HEAD itself) does not exist; anything else is not an answer
    if (r.status === 0) return true;
    return r.status === 128 || r.status === 1 ? false : undefined;
  }
  return undefined;
}

class VcsUnanswered extends TaggedError("VcsUnanswered")<{
  message: string;
}> {}

export async function runVcs(
  cmd: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string } | undefined> {
  const signal = AbortSignal.timeout(5000);
  const result = await Result.tryPromise({
    try: async () => {
      const proc = Bun.spawn(cmd, {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        signal,
      });
      const readBounded = async (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 1024 * 1024) {
            proc.kill();
            return null;
          }
          chunks.push(value);
        }
        return Buffer.concat(chunks).toString("utf8");
      };
      const [stdout, stderr, status] = await Promise.all([
        readBounded(proc.stdout),
        readBounded(proc.stderr),
        proc.exited,
      ]);
      return signal.aborted || stdout === null || stderr === null
        ? undefined
        : { status, stdout };
    },
    // No answer is not 'not committed': the caller gets undefined and does not take it as absence.
    catch: (cause) => new VcsUnanswered({ message: errorMessage(cause) }),
  });
  return result.isOk() ? result.value : undefined;
}

// ---------------------------------------------------------------------------------------------
// finding julia behind wrappers

type Launch = { args: string[]; env: string[]; cwd: string };

/** Drop leading flags, consuming the next word for the flags in `withValue`. */
function dropFlags(args: string[], withValue: ReadonlySet<string>): string[] {
  let rest = args;
  while (rest[0]?.startsWith("-") === true) {
    const f = rest[0];
    if (f === "--") return rest.slice(1);
    rest = rest.slice(withValue.has(f) ? 2 : 1);
  }
  return rest;
}

const NONE: ReadonlySet<string> = new Set();

function afterDashes(args: string[], withValue: ReadonlySet<string>): string[] {
  const dash = args.indexOf("--");
  return dash === -1 ? dropFlags(args, withValue) : args.slice(dash + 1);
}

function afterMise(args: string[]): string[] {
  const sub = args.findIndex((x) => !x.startsWith("-"));
  const verb = args[sub];
  if (verb !== "exec" && verb !== "x") return [];
  const rest = args.slice(sub + 1);
  const dash = rest.indexOf("--");
  if (dash !== -1) return rest.slice(dash + 1);
  // `mise exec TOOL@VER cmd …`: tool specs carry an `@`
  const flagless = dropFlags(rest, new Set(["-C", "--cd", "-E", "--env"]));
  const cmd = flagless.findIndex((x) => !x.includes("@"));
  return cmd === -1 ? [] : flagless.slice(cmd);
}

function afterTaskset(args: string[]): string[] {
  const rest = dropFlags(args, new Set(["-c", "--cpu-list"]));
  return args.includes("-c") || args.includes("--cpu-list")
    ? rest
    : rest.slice(1); // the hex mask
}

const WRAPPER_ARGS: Record<string, (args: string[]) => string[]> = {
  "agent-resource-run": (a) => afterDashes(a, new Set(["--manifest"])),
  mise: afterMise,
  setsid: (a) => dropFlags(a, NONE),
  nohup: (a) => a,
  taskset: afterTaskset,
  "systemd-run": (a) =>
    dropFlags(
      a,
      new Set([
        "-p",
        "--property",
        "-u",
        "--unit",
        "-E",
        "--setenv",
        "-H",
        "-M",
        "--slice",
        "-G",
      ]),
    ),
  ionice: (a) => dropFlags(a, new Set(["-c", "-n", "-p", "-P", "-u"])),
  stdbuf: (a) => dropFlags(a, new Set(["-i", "-o", "-e"])),
};

/** The commands a shell string runs, or undefined when it is not `sh -c STR` / unparseable. */
function shellString(args: string[], cwd: string): ShellCommand[] | undefined {
  const flag = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/u.test(a));
  const script = flag === -1 ? undefined : args[flag + 1];
  return script === undefined ? undefined : parseShell(script, cwd)?.commands;
}

/** Every julia launch in `commands` (shell strings are followed up to MAX_DEPTH). */
function juliaLaunches(commands: ShellCommand[], depth: number): Launch[] {
  const out: Launch[] = [];
  for (const command of commands) {
    out.push(...juliaLaunchesInCommand(command, depth));
  }
  return out;
}

function juliaLaunchesInCommand(c: ShellCommand, depth: number): Launch[] {
  const out: Launch[] = [];
  let words = c.words;
  const env = [...c.assignments];
  for (let guard = 0; guard < 12 && words.length > 0; guard++) {
    const eff = effective({ ...c, words });
    if (eff === undefined) return out;
    // env X=… and friends: the words the wrapper strip consumed before the program
    const consumed = words.slice(0, words.length - eff.args.length - 1);
    env.push(...consumed.filter((w) => ENV_ASSIGNMENT.test(w)));
    if (JULIA_NAME.test(eff.name)) {
      out.push({ args: eff.args, env, cwd: c.cwd });
      return out;
    }
    if (/^(?:ba|z|da|k)?sh$/u.test(eff.name)) {
      out.push(...shellLaunches(eff.args, c.cwd, depth));
      return out;
    }
    const unwrap = WRAPPER_ARGS[eff.name];
    if (unwrap === undefined) return out;
    words = unwrap(eff.args);
  }
  return out;
}

function shellLaunches(args: string[], cwd: string, depth: number): Launch[] {
  if (depth >= MAX_DEPTH) return [];
  const inner = shellString(args, cwd);
  return inner === undefined ? [] : juliaLaunches(inner, depth + 1);
}

// ---------------------------------------------------------------------------------------------
// julia's own command line

// Long options that take no value from the NEXT word (a value, if any, rides on `=`); every other
// long option takes its value from `=` or from the next word (getopt_long required_argument).
const LONG_NO_NEXT = new Set([
  "version",
  "help",
  "help-hidden",
  "interactive",
  "quiet",
  "project",
  "code-coverage",
  "track-allocation",
  "worker",
  "optimize",
  "lisp",
  "strip-metadata",
  "task-metrics",
]);
const SHORT_VALUE = new Set(["e", "E", "L", "J", "C", "t", "p", "H"]);

type JuliaArgs = {
  project: string | undefined; // "" = bare --project (the cwd's project)
  inline: boolean;
  query: boolean;
  program: string | undefined;
  loads: string[];
};

function parseJuliaArgs(args: string[]): JuliaArgs {
  const r: JuliaArgs = {
    project: undefined,
    inline: false,
    query: false,
    program: undefined,
    loads: [],
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      r.program = args[i + 1];
      return r;
    }
    if (a === "-" || !a.startsWith("-")) {
      r.program = a;
      return r;
    }
    if (a.startsWith("--")) {
      i = parseLongJuliaOption(args, i, r);
      continue;
    }
    if (a === "-v" || a === "-h") r.query = true;
    const flag = a.charAt(1);
    if (!SHORT_VALUE.has(flag)) continue;
    const value = a.length > 2 ? a.slice(2) : args[++i];
    if (flag === "e" || flag === "E") r.inline = true;
    else if (flag === "L" && value !== undefined) r.loads.push(value);
  }
  return r;
}

function parseLongJuliaOption(
  args: string[],
  index: number,
  result: JuliaArgs,
): number {
  const option = args[index] ?? "";
  const eq = option.indexOf("=");
  const name = (eq === -1 ? option : option.slice(0, eq)).slice(2);
  let value = eq === -1 ? undefined : option.slice(eq + 1);
  let nextIndex = index;
  if (value === undefined && !LONG_NO_NEXT.has(name)) {
    nextIndex++;
    value = args[nextIndex];
  }
  if (name === "project") result.project = value ?? "";
  else if (name === "eval" || name === "print") result.inline = true;
  else if (name === "load" && value !== undefined) result.loads.push(value);
  else if (name === "version" || name === "help" || name === "help-hidden")
    result.query = true;
  return nextIndex;
}

// ---------------------------------------------------------------------------------------------
// judgment

const hasVar = (s: string): boolean => /[$`]/u.test(s);

/** Is example-research in play for this launch: cwd or --project/JULIA_PROJECT inside a working copy? */
async function inWorkingCopy(l: Launch, a: JuliaArgs): Promise<boolean> {
  if ((await workingCopyOf(l.cwd)) !== null) return true;
  const project =
    a.project ??
    l.env.findLast((e) => e.startsWith("JULIA_PROJECT="))?.slice(14);
  if (project === undefined || project.startsWith("@")) return false;
  if (hasVar(project)) return true; // not statically known: assume the worst
  const dir = project === "" ? l.cwd : resolve(l.cwd, expandHome(project));
  return (await workingCopyOf(dir)) !== null;
}

/** Why this julia launch is scratch execution, or undefined. */
async function judgeLaunch(l: Launch): Promise<string | undefined> {
  const a = parseJuliaArgs(l.args);
  if (a.query && a.program === undefined && !a.inline) return undefined;
  const context = await inWorkingCopy(l, a);

  if (a.inline) {
    return context ? "julia -e/-E/--eval runs an inline program" : undefined;
  }
  if (a.program === undefined || a.program === "-") {
    return context
      ? "julia reads its program from stdin/a heredoc or starts a bare REPL"
      : undefined;
  }
  for (const p of [a.program, ...a.loads]) {
    const why = await judgeProgram(p, l.cwd, context);
    if (why !== undefined) return why;
  }
  return undefined;
}

async function judgeProgram(
  program: string,
  cwd: string,
  context: boolean,
): Promise<string | undefined> {
  if (hasVar(program))
    return context
      ? `the julia program path ${program} is not statically known`
      : undefined;
  const abs = resolve(cwd, expandHome(program));
  const root = await workingCopyOf(abs);
  if (root === null) return outsideWorkingCopyReason(abs, context);
  const rel = relative(root, await realish(abs));
  const tracked = await isTracked(root, rel);
  if (tracked === undefined)
    return `could not verify that ${rel} is tracked in ${root} (jj/git failed) — failing closed`;
  if (tracked) return undefined;
  const missing = (await exists(abs))
    ? ""
    : "; the file does not exist on disk";
  return `${rel} is untracked in ${root} (not in @-/HEAD${missing}): commit it first`;
}

function outsideWorkingCopyReason(
  abs: string,
  context: boolean,
): string | undefined {
  if (!context) return undefined;
  return `${abs} is a julia script outside every example-research working copy`;
}

/** Why this Bash command must be refused, or undefined. `cwd` is where the shell starts. */
export async function scratchReason(
  command: string,
  cwd: string,
): Promise<string | undefined> {
  if (!/julia/u.test(command)) return undefined;
  const parsed = parseShell(command, cwd);
  if (parsed === undefined) {
    // the parser is not sure what runs: judge by text, but only where example-research is in play
    if (!JULIA_WORD.test(command)) return undefined;
    if ((await workingCopyOf(cwd)) === null && !/firedancer/u.test(command))
      return undefined;
    return "the command could not be parsed and runs julia";
  }
  for (const launch of juliaLaunches(parsed.commands, 0)) {
    const why = await judgeLaunch(launch);
    if (why !== undefined) return why;
  }
  return undefined;
}

async function main(): Promise<void> {
  const payload = readStdinJson();
  if (payload === undefined) {
    // FATAL: the payload is not JSON, so nothing could be classified; fail closed with the one fix
    decidePre(
      "deny",
      "official-execution: hook error while classifying the command " +
        "(invalid JSON payload) — failing closed. " +
        "Fix ~/.claude/hooks/enforce-official-execution.ts before retrying.",
    );
    return;
  }
  if (strAt(payload, "tool_name") !== "Bash") return;
  const command = strAt(payload, "tool_input", "command");
  if (command === undefined || !/julia/u.test(command)) return;
  const cwd = strAt(payload, "cwd");
  const why = await scratchReason(
    command,
    cwd !== undefined && cwd !== "" ? cwd : process.cwd(),
  );
  // SINGLE-AXIS: this deny decides only whether a Julia launch follows the official execution route.
  if (why !== undefined)
    decidePre("deny", `official-execution: ${why}. ${OFFICIAL_ROUTE}`);
}

class CommandUnjudged extends TaggedError("CommandUnjudged")<{
  message: string;
}> {}

if (import.meta.main) {
  const r = await Result.tryPromise({
    try: main,
    catch: (cause) => new CommandUnjudged({ message: errorMessage(cause) }),
  });
  if (r.isErr()) {
    // FATAL: the hook itself failed, so the command could not be classified; fail closed
    decidePre(
      "deny",
      `official-execution: hook error while classifying the command ` +
        `(${r.error.message}) — failing closed. ` +
        `Fix ~/.claude/hooks/enforce-official-execution.ts before retrying.`,
    );
  }
  process.exitCode = 0;
}
