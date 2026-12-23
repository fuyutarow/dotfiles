// PreToolUse gate (matcher: Bash), Claude only — a long or waiting Bash call runs in the BACKGROUND.
//
// Owner, 2026-10-06: 「ctrl+b で明示的に bg にやってるけど、本来常に そうあるべき」. A foreground Bash
// call holds the whole session: the human cannot talk to the coordinator until it returns, and
// had to press ctrl+b by hand, again and again, on waits the coordinator itself had started.
// Claude Code has no setting that makes a call background by its length; this gate refuses the
// foreground form:
//
//   deny when run_in_background is not true AND
//     - this command, or any step of it (`a && b`), has MEASURED over FOREGROUND_MEASURED_MAX_MS here
//       (bash-durations.ts; record-bash-duration.ts keeps the history) — the rule that matters:
//       owner 2026-10-06 「in background が規定にならないのだけど」 after `mise run commit` (no
//       timeout, no loop, minutes long) passed the two text rules below, or
//     - timeout > FOREGROUND_MAX_MS (asking for more than the default bound announces a long call), or
//     - the command is a wait loop: `until`/`while` … `sleep`.
// A dispatched `claude -p` worker has no human session to hold and cannot receive a background
// completion notice. `run-claude.ts` marks that child with AGX_WORKER=1; in that
// session all three background rules are lifted. The worker's own run-claude timeout still bounds it.
//
// An allowed foreground call has its start recorded, so its duration is measured too. A command
// never measured passes once; from then on its own history decides. run_in_background is a Claude
// Code tool field (Codex has no such mode), so this is a Claude hook (agents/claude/settings.json).
//
// THE OTHER DIRECTION (2026-10-08, example-research coordinator): `agx worker run … --continue … &` run inside a
// call that already had run_in_background:true. The harness observes the OUTER shell; the inner `&`
// job outlives it unobserved, so its result never reached the session and nothing caught it. So when
// run_in_background is true, a shell-level `&` whose job is never `wait`ed in the same script is
// denied (unwaitedJobs below). setsid/nohup/disown are NOT this rule's: enforce-supervised-execution
// already denies them. A nested shell string (`bash -c 'x &'`) is judged like the top level, the way
// that hook judges a detacher in one; a string handed to another program (`ssh host 'x &'`) is data.
// FAIL CLOSED (run.sh --fail-closed).

import { leave } from "@dotfiles/shared/src/leave.ts";
import { at, num, strAt } from "@dotfiles/hooks/narrow.ts";
import {
  type ShellCommand,
  effective,
  parseShell,
} from "@dotfiles/hooks/shell-syntax.ts";
import {
  coordinatorPath,
  insidePath,
  readPath,
  readRepositoryRoot,
  shellQuote,
} from "@dotfiles/hooks/read-path.ts";
import { statSync } from "node:fs";
import {
  AGX_WORKER_ENV,
  AGX_WORKER_VALUE,
} from "@dotfiles/shared/src/worker-env.ts";
import {
  commandKey,
  exactKey,
  historyShapeKeys,
  judgedMs,
  recordStart,
  stateDir,
} from "#hooks/bash-durations.ts";
import { decidePre, readStdinJson } from "#hooks/lib.ts";

export const FOREGROUND_MAX_MS = 120_000;
// How long the human may be kept waiting on a call the coordinator started in front. 5 s, the
// owner's bound (2026-10-06: 「5sで終わらなかったら bg送りにしたい」 after a 20 s `bun test` showed
// "ctrl+b to run in background"); a quick read, sed or ssh probe stays under it.
export const FOREGROUND_MEASURED_MAX_MS = 5000;
const SMALL_VIEWER_MAX_BYTES = 1024 * 1024;
const WAIT_LOOP = /\b(?:until|while)\b[\s\S]*?\bsleep\b/u;

/** Why this Bash call must go to the background, or undefined when it may stay in front.
 *  `measured` is the median duration of this command's kind here, when known. */
export function backgroundReason(
  input: unknown,
  measured?: { key: string; ms: number },
  isWorker = false,
): string | undefined {
  if (isWorker) return undefined;
  if (at(input, "run_in_background") === true) return undefined;
  if (measured !== undefined && measured.ms > FOREGROUND_MEASURED_MAX_MS)
    return `\`${measured.key}\` has taken ${Math.round(measured.ms / 1000)} s here (the larger of its median and its latest run) (the foreground maximum is ${FOREGROUND_MEASURED_MAX_MS / 1000} s)`;
  const timeout = num(at(input, "timeout"));
  if (timeout !== undefined && timeout > FOREGROUND_MAX_MS)
    return `it asks for a ${Math.round(timeout / 1000)} s timeout (the foreground maximum is ${FOREGROUND_MAX_MS / 1000} s)`;
  if (WAIT_LOOP.test(strAt(input, "command") ?? ""))
    return "it is a wait loop (until/while … sleep)";
  return undefined;
}

const LEADING_WORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
]);
const OPERATOR_CHARS = new Set([";", "&", "|", "(", ")", "<", ">"]);

class JobScanner {
  private i = 0;
  private word = "";
  private cmdStart = true;
  /** Unwaited-job count of each open scope; index 0 is the script itself. */
  private readonly scopes: number[] = [0];
  private unwaited = 0;
  private readonly jobOperators: number[] = [];
  private heredocs: { delim: string; strip: boolean }[] = [];

  constructor(private readonly s: string) {}

  /** How many `&` jobs of the script are never waited in their scope. */
  run(): number {
    while (this.i < this.s.length) this.step();
    this.endWord();
    return this.unwaited + this.scopes.reduce((a, b) => a + b, 0);
  }

  /** Run first; each actual job operator becomes a sequential separator, quotes stay data. */
  observedCommand(): string {
    return this.s
      .split("")
      .map((ch, index) => (this.jobOperators.includes(index) ? ";" : ch))
      .join("");
  }

  private get top(): number {
    return this.scopes.length - 1;
  }

  /** The text from the cursor to `to` is data: it joins the current word as an opaque piece. */
  private opaque(to: number): void {
    this.i = to;
    this.word += "\0";
  }

  private endWord(): void {
    if (this.word === "") return;
    if (this.cmdStart && this.word === "wait") this.scopes[this.top] = 0;
    this.cmdStart = this.cmdStart && LEADING_WORDS.has(this.word);
    this.word = "";
  }

  private step(): void {
    const c = this.s.charAt(this.i);
    if (c === " " || c === "\t") {
      this.endWord();
      this.i++;
    } else if (c === "\n") this.newline();
    else if (c === "#" && this.word === "") this.skipComment();
    else if (c === "\\") this.opaque(this.i + 2);
    else if (c === "'" || c === '"' || c === "`")
      this.opaque(afterQuote(this.s, this.i + 1, c));
    else if (c === "$") this.dollar();
    else if (OPERATOR_CHARS.has(c)) this.operator(c);
    else {
      this.word += c;
      this.i++;
    }
  }

  private skipComment(): void {
    const nl = this.s.indexOf("\n", this.i);
    this.i = nl === -1 ? this.s.length : nl;
  }

  private newline(): void {
    this.endWord();
    this.i++;
    this.cmdStart = true;
    const queue = this.heredocs;
    this.heredocs = [];
    for (const h of queue) this.skipHeredoc(h);
  }

  /** A heredoc body is data: skip lines up to the one that is the delimiter. */
  private skipHeredoc(h: { delim: string; strip: boolean }): void {
    while (this.i < this.s.length) {
      let nl = this.s.indexOf("\n", this.i);
      if (nl === -1) nl = this.s.length;
      const raw = this.s.slice(this.i, nl);
      this.i = Math.min(nl + 1, this.s.length);
      if ((h.strip ? raw.replace(/^\t+/u, "") : raw) === h.delim) return;
    }
  }

  private dollar(): void {
    const next = this.s.charAt(this.i + 1);
    if (next === "(" && this.s.charAt(this.i + 2) === "(")
      this.opaque(afterParen(this.s, this.i + 1)); // $(( arithmetic ))
    else if (next === "{") this.opaque(afterBrace(this.s, this.i + 1));
    else if (next === "(") this.openScope(2);
    else {
      this.word += "$";
      this.i++;
    }
  }

  private openScope(width: number): void {
    this.endWord();
    this.scopes.push(0);
    this.i += width;
    this.cmdStart = true;
  }

  private closeScope(): void {
    this.endWord();
    if (this.scopes.length > 1) this.unwaited += this.scopes.pop() ?? 0;
    this.cmdStart = false;
    this.i++;
  }

  private operator(c: string): void {
    const next = this.s.charAt(this.i + 1);
    if (c === "(" && next === "(") {
      // (( arithmetic )) at command position; `& ` in it is bitwise-and
      this.endWord();
      this.opaque(afterParen(this.s, this.i));
      return;
    }
    if (c === "(") this.openScope(1);
    else if (c === ")") this.closeScope();
    else if (c === ";") this.separate(1);
    else if (c === "|") this.separate(next === "|" || next === "&" ? 2 : 1);
    else if (c === "&") this.ampersand(next);
    else this.redirect(c, next);
  }

  /** `;` `|` `||` `|&`: the next word starts a command. */
  private separate(width: number): void {
    this.endWord();
    this.i += width;
    this.cmdStart = true;
  }

  private ampersand(next: string): void {
    this.endWord();
    if (next === "&") {
      this.i += 2; // &&
      this.cmdStart = true;
    } else if (next === ">") {
      this.i += this.s.charAt(this.i + 2) === ">" ? 3 : 2; // &> &>>
      this.cmdStart = false;
    } else if (this.i > 0 && /[<>]/u.test(this.s.charAt(this.i - 1))) {
      this.i++; // >&2  2>&1  <&3
      this.cmdStart = false;
    } else {
      this.jobOperators.push(this.i);
      this.scopes[this.top] = (this.scopes[this.top] ?? 0) + 1;
      this.i++;
      this.cmdStart = true;
    }
  }

  private redirect(c: string, next: string): void {
    this.endWord();
    const heredoc =
      c === "<" && next === "<" && this.s.charAt(this.i + 2) !== "<";
    if (heredoc) this.readHeredocDelimiter();
    else this.i += c === "<" && next === "<" ? 3 : 1;
  }

  /** `<<DELIM` / `<<-DELIM` / `<<'DELIM'`: queue the body to skip at the next newline. */
  private readHeredocDelimiter(): void {
    this.i += 2;
    const strip = this.s.charAt(this.i) === "-";
    if (strip) this.i++;
    while (/[ \t]/u.test(this.s.charAt(this.i))) this.i++;
    let raw = "";
    while (this.i < this.s.length) {
      const ch = this.s.charAt(this.i);
      if (/[\s;&|()<>]/u.test(ch)) break;
      raw += ch;
      this.i++;
    }
    this.heredocs.push({ delim: raw.replaceAll(/["'\\]/gu, ""), strip });
  }
}

/** A small, read-only file view should not inherit a slow run from the command history. */
export function isSmallFileViewer(
  command: string,
  cwd = process.cwd(),
): boolean {
  const parsed = parseShell(command, cwd);
  if (parsed === undefined || parsed.commands.length === 0) return false;
  const compound = parsed.commands.length > 1;
  const first = parsed.commands[0];
  const second = parsed.commands[1];
  const simpleCatCut =
    parsed.commands.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    effective(first)?.name === "cat" &&
    effective(second)?.name === "cut" &&
    second.sep === "|";
  const repo = readRepositoryRoot(cwd);
  const seen = { viewed: false };
  const allowed = parsed.commands.every((c) => {
    if (
      c.nested ||
      c.header ||
      c.leading.length > 0 ||
      c.assignments.length > 0 ||
      c.heredocs.length > 0 ||
      !["", ";", "&&", "||", "|", "\n"].includes(c.sep)
    )
      return false;
    const eff = effective(c);
    if (eff === undefined) return false;
    if (eff.name === "printf") {
      const append = c.redirects.length === 1 ? c.redirects[0] : undefined;
      if (
        append?.op !== ">>" ||
        eff.args.some((arg) => /[$`]/u.test(arg)) ||
        append.target === ""
      )
        return false;
      const target = readPath(append.target, c);
      if (!target.resolved) return false;
      const st = statSync(target.path, { throwIfNoEntry: false });
      seen.viewed = true;
      return st?.isFile() === true && st.size < SMALL_VIEWER_MAX_BYTES;
    }
    if (eff.name === "cut")
      return parsed.commands[1] === c && c.sep === "|" && !c.dynamic;
    if (c.redirects.length > 0) return false;
    if (compound && eff.name === "echo")
      return !c.dynamic || eff.args.every((arg) => readPath(arg, c).resolved);
    const operands = viewerOperands(eff.name, eff.args);
    if (operands.length === 0) return false;
    seen.viewed = true;
    return operands.every((operand) => {
      const target = readPath(operand, c);
      if (!target.resolved) return false; // Size must be measured, never inferred for unknown paths.
      if (
        (compound || c.dynamic) &&
        !simpleCatCut &&
        (!coordinatorPath(target.path) || insidePath(target.path, repo))
      )
        return false;
      const st = statSync(target.path, { throwIfNoEntry: false });
      return st?.isFile() === true && st.size < SMALL_VIEWER_MAX_BYTES;
    });
  });
  return (
    allowed &&
    seen.viewed &&
    (simpleCatCut || new JobScanner(command).run() === 0)
  );
}

function viewerOperands(name: string, args: string[]): string[] {
  if (name === "cat")
    return args.some((a) => a.startsWith("-") && a !== "--")
      ? []
      : args.filter((a) => a !== "--");
  if (
    name === "tail" &&
    args.some(
      (a) =>
        /^-[^-]*[fF]/u.test(a) || a === "--follow" || a.startsWith("--follow="),
    )
  )
    return [];
  if (name === "head" || name === "tail" || name === "wc")
    return optionOperands(args);
  if (name === "jq") {
    const filter = args.findIndex((arg) => !arg.startsWith("-"));
    return filter < 0
      ? []
      : args.slice(filter + 1).filter((arg) => arg !== "-");
  }
  if (
    name === "sed" &&
    args.includes("-n") &&
    !args.some((a) => /^-i|^--in-place/u.test(a))
  ) {
    const script = args.findIndex((a) => a !== "-n" && !a.startsWith("-"));
    return script < 0 ? [] : args.slice(script + 1).filter((a) => a !== "-");
  }
  return [];
}

function optionOperands(args: string[]): string[] {
  const skipNext = new Set(["-n", "-c", "--lines", "--bytes", "--files0-from"]);
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") return [...files, ...args.slice(i + 1)];
    if (skipNext.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith("-") && arg !== "-") files.push(arg);
  }
  return files;
}

// --- shell-level `&` inside an already-backgrounded call ---------------------------------------
//
// shell-syntax.ts cannot express this: it records the operator that ENDED the previous command
// (`sep`), and the empty command after a trailing `&` — `a &`, or `a &⏎wait` — is dropped, so the
// job is invisible to it. This is a small local scanner for the one question "which `&` jobs are
// never waited?". It reads quotes, escapes, comments, heredoc bodies, `${…}`, `$((…))` and backticks
// as data; `&&` `&>` `>&` `<&` `|&` are not jobs. A `wait` at command position clears the jobs of
// its own scope (a `( … )` subshell is a scope of its own; a `{ … }` group is not). It never throws.

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Index just after the `)` that closes the `(` at `open`; the end of `s` when it never closes. */
function afterParen(s: string, open: number): number {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const ch = s.charAt(k);
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return k + 1;
  }
  return s.length;
}

/** Index just after the `}` that closes the `{` at `open`; the end of `s` when it never closes. */
function afterBrace(s: string, open: number): number {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const ch = s.charAt(k);
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return k + 1;
  }
  return s.length;
}

/** Index just after the `quote` that closes the one opened before `from`; backslash escapes unless single. */
function afterQuote(s: string, from: number, quote: string): number {
  for (let k = from; k < s.length; k++) {
    const ch = s.charAt(k);
    if (ch === "\\" && quote !== "'") k++;
    else if (ch === quote) return k + 1;
  }
  return s.length;
}

/** The scripts a shell-feeding command runs from text: `sh -c STR`, a heredoc fed to a shell, `eval`. */
function nestedScriptTexts(command: string): string[] {
  const parsed = parseShell(command);
  if (parsed === undefined) return [];
  return parsed.commands.flatMap((c) => {
    const eff = effective(c);
    if (eff === undefined) return [];
    if (eff.name === "eval") return [eff.args.join(" ")];
    if (!SHELL_NAMES.has(eff.name)) return [];
    const flag = eff.args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/u.test(a));
    const script = flag === -1 ? undefined : eff.args[flag + 1];
    return (script === undefined ? [] : [script]).concat(c.heredocs);
  });
}

/** Why a command that already runs in the background must not start a shell-level `&` job it never
 *  waits, or undefined when it starts none. Judged by what the command EXECUTES. */
export function unwaitedJobs(command: string): string | undefined {
  if (!command.includes("&")) return undefined;
  const top = new JobScanner(command).run();
  const nested =
    top > 0
      ? 0
      : nestedScriptTexts(command).reduce(
          (n, script) => n + new JobScanner(script).run(),
          0,
        );
  if (top === 0 && nested === 0) return undefined;
  return (
    `this call already runs with run_in_background: true, and its command starts ${top + nested} ` +
    `shell-level background job${top + nested === 1 ? "" : "s"} (\`&\`)${top === 0 ? " inside a nested shell string" : ""} ` +
    `that it never \`wait\`s for. The harness observes only the outer shell: the inner \`&\` job outlives it ` +
    `unobserved, so its exit status and output never reach this session. Fix, in order: ` +
    `(1) drop the \`&\` — the call is already backgrounded and you are re-invoked when it exits; ` +
    `(2) to run several in parallel but observed, end the script with \`wait\` (\`a & b & wait\`); ` +
    `(3) for work that must outlive this session, a NAMED transient unit: \`systemd-run --user --unit=<name> …\`.`
  );
}

function observedBackgroundCommand(command: string, depth = 0): string {
  const scanner = new JobScanner(command);
  scanner.run();
  let rewritten = scanner.observedCommand();
  if (depth >= 6) return rewritten;
  const parsed = parseShell(command);
  for (const c of parsed?.commands.filter((segment) => !segment.nested) ?? []) {
    const eff = effective(c);
    if (
      eff === undefined ||
      (!SHELL_NAMES.has(eff.name) && eff.name !== "eval")
    )
      continue;
    const texts = [
      ...new Set([...nestedScriptTexts(c.rawWords.join(" ")), ...c.heredocs]),
    ];
    for (const script of texts)
      rewritten = replaceNestedScript(rewritten, c, script, depth);
  }
  return rewritten;
}

function replaceNestedScript(
  command: string,
  c: ShellCommand,
  script: string,
  depth: number,
): string {
  const rewritten = observedBackgroundCommand(script, depth + 1);
  const raw = c.rawWords[c.words.indexOf(script)];
  return command.replace(
    raw ?? script,
    raw === undefined ? rewritten : shellQuote(rewritten),
  );
}

const payload = import.meta.main ? readStdinJson() : undefined;
const input = at(payload, "tool_input");
const isBash = strAt(payload, "tool_name") === "Bash";
const isWorker = process.env[AGX_WORKER_ENV] === AGX_WORKER_VALUE;
const command = isBash ? (strAt(input, "command") ?? "") : "";
const key = isBash ? commandKey(command) : undefined;
const exact = exactKey(command);
const dir = stateDir();
// Judge the exact call and its steps alongside eligible coarse shapes: a known slow `bun test`
// still protects a compound call, while unrelated cheap commands do not share shape history.
const parsedForHistory = parseShell(command);
const exactKeys = [
  exact,
  ...(parsedForHistory?.commands.map((c) => exactKey(c.rawWords.join(" "))) ??
    []),
];
const measuredFor = async (keys: string[]) =>
  (
    await Promise.all(
      [...new Set(keys)].map(async (historyKey) => {
        const ms = await judgedMs(dir, historyKey);
        return ms === undefined ? undefined : { key: historyKey, ms };
      }),
    )
  )
    .filter((entry) => entry !== undefined)
    .toSorted((a, b) => b.ms - a.ms)[0];
const exactMeasured = await measuredFor(exactKeys);
const measured = await measuredFor(historyShapeKeys(command));
const inner =
  isBash && at(input, "run_in_background") === true
    ? unwaitedJobs(command)
    : undefined;
// SINGLE-AXIS: one question (may a backgrounded call start work the harness cannot see?)
if (inner !== undefined) {
  decidePre(
    "deny",
    `background-waits: ${inner} Rewrite command: ${JSON.stringify(observedBackgroundCommand(command))} with run_in_background: true.`,
  );
  await leave(0);
}
const shapeForCall = isSmallFileViewer(
  command,
  strAt(payload, "cwd") ?? process.cwd(),
)
  ? undefined
  : measured;
const historyForCall = [exactMeasured, shapeForCall]
  .filter((entry) => entry !== undefined)
  .toSorted((a, b) => b.ms - a.ms)[0];
const why = isBash
  ? backgroundReason(input, historyForCall, isWorker)
  : undefined;
// SINGLE-AXIS: one question (may this call hold the session?) — its triggers share one resend
if (why !== undefined) {
  decidePre(
    "deny",
    `background-waits: this Bash call must not hold the session — ${why}. Resend it with ` +
      `run_in_background: true (you are re-invoked when it exits; read its output file then). ` +
      `Rewrite command: ${JSON.stringify(command)} with run_in_background: true. ` +
      `The human should never have to press ctrl+b on a wait you started.`,
  );
  await leave(0);
}
// Allowed in front: measure it (record-bash-duration.ts closes the record on PostToolUse).
const toolUseId = strAt(payload, "tool_use_id");
if (
  key !== undefined &&
  toolUseId !== undefined &&
  at(input, "run_in_background") !== true
)
  recordStart(
    dir,
    toolUseId,
    historyShapeKeys(command).length === 1 &&
      parsedForHistory?.commands.length === 1
      ? key
      : exact,
    Temporal.Now.instant().epochMilliseconds,
    exact,
  );
