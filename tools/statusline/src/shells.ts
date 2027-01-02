import { ageMs } from "@dotfiles/shared/src/clock.ts";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import {
  mkdir,
  opendir,
  open,
  readFile,
  readlink,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { DIM, pctColor, roles, RST } from "#src/ansi.ts";
import { padDisplay, truncateDisplay } from "#src/dispatch-display.ts";
import { dur } from "#src/jobs.ts";
import { jsonOf, z } from "#src/zod.ts";

const PID_LIMIT = 8192;
const FD_LIMIT = 256;
const FDINFO_LIMIT = 4096;
const CMDLINE_LIMIT = 16384;
/** Label budget when the render has no known terminal width. */
const DEFAULT_COLUMNS = 80;
/** Cells of " │ working" after a shell row's prefix; narrower rows show the prefix alone. */
const SHELL_STATE_CELLS = 10;
/** Cells of " │ working · $ " between a shell row's prefix and its command. */
const SHELL_ACTIVITY_CELLS = 15;
const EVAL_OPEN = "&& eval '";
// The wrapper's tail after the quoted command. Claude Code dropped the stdin redirect in 2026-12
// (`' < /dev/null && pwd -P >|` became `' && pwd -P >|`); both forms are read.
const WRAPPER_TAIL = /' (?:< \/dev\/null )?&& pwd -P >\|/gu;
const TASK_FILE = /^[a-zA-Z0-9-]+\.output$/u;
/** Bytes read from the end of the session transcript to find shell descriptions. */
const TRANSCRIPT_TAIL = 8 * 1024 * 1024;
/** Widest description a shell row shows; longer ones end in "…". */
const DESCRIPTION_CELLS = 48;
/** A narrower description budget than this shows no description at all. */
const DESCRIPTION_MIN_CELLS = 8;
/**
 * `description` is the human summary the agent gave the Bash call that started the shell
 * (the tool_use `input.description` in the session transcript).
 */
export type ShellRow = {
  id: string;
  seconds: number;
  command?: string;
  /** A Claude Code wrapper whose shape this parser does not know: shown, never dropped. */
  commandUnrecognized?: true;
  description?: string;
};

/** A Claude Code wrapper argv whose command could not be located. */
export const UNRECOGNIZED_WRAPPER = Symbol("unrecognized Claude Code wrapper");
type WrapperCommand = string | typeof UNRECOGNIZED_WRAPPER;
/** `reason` names the check that failed; it is printed after `shells: unknown`. */
export type ShellScan =
  | { kind: "known"; rows: ShellRow[] }
  | { kind: "unknown"; reason: string };
const unknown = (reason: string): ShellScan => ({ kind: "unknown", reason });
const errorSchema = z.object({ code: z.string().optional() });

/** One entry makes the whole scan unknown. */
class ScanBroken extends TaggedError("ScanBroken")<{ message: string }> {}
/** One scanned entry, skipped or counted. */
type Verdict = Result<void, ScanBroken>;
const fine: Verdict = Result.ok();
const broken = (message: string) => Result.err(new ScanBroken({ message }));

/** A read failed; the caller classifies it by the code. */
class ReadFailed extends TaggedError("ReadFailed")<{
  code: string | undefined;
  message: string;
}> {}
const settle = <T>(work: Promise<T>): Promise<Result<T, ReadFailed>> =>
  Result.tryPromise({
    try: () => work,
    catch: (cause: unknown) =>
      new ReadFailed({
        code: errorSchema.safeParse(cause).data?.code,
        message: errorMessage(cause),
      }),
  });

const code = (error: ReadFailed): string => error.code ?? error.message;

/** Lists a directory with at most `limit` entries; undefined when it holds more. */
async function entries(
  path: string,
  limit: number,
): Promise<string[] | undefined> {
  const dir = await opendir(path);
  const names: string[] = [];
  for await (const item of dir) {
    names.push(item.name);
    if (names.length > limit) return undefined;
  }
  return names;
}
const gone = (error: ReadFailed): boolean => error.code === "ENOENT";
/**
 * The kernel refuses the fd listing of a same-UID process that is not dumpable
 * (sshd-session, ssh-agent, sd-pam). Such a process is not inspectable by any
 * same-UID reader, so it is skipped rather than turning the whole scan unknown.
 */
const refused = (error: ReadFailed): boolean =>
  error.code === "EACCES" || error.code === "EPERM";
/** A vanished or refused process is skipped; any other read failure makes the scan unknown. */
function skippable(error: ReadFailed, where: string): Verdict {
  if (refused(error) || gone(error)) return fine;
  return broken(`${where} unreadable: ${code(error)}`);
}

/**
 * The command a Claude Code shell runs, from the argv of its wrapper process:
 * `/usr/bin/zsh -c source …/shell-snapshots/… && … && eval '<cmd>' < /dev/null && pwd -P >| …`.
 * Undefined for an argv that is not a Claude Code wrapper (no shell snapshot). A wrapper whose
 * command cannot be located (a new wrapper shape, or a tail past the bounded read) is
 * UNRECOGNIZED_WRAPPER, so the row says so instead of silently losing its command.
 */
export function commandFromWrapper(argv: string): WrapperCommand | undefined {
  if (!argv.includes("/shell-snapshots/")) return undefined;
  const start = argv.indexOf(EVAL_OPEN);
  const end = [...argv.matchAll(WRAPPER_TAIL)].at(-1)?.index ?? -1;
  if (start < 0 || end < start + EVAL_OPEN.length) return UNRECOGNIZED_WRAPPER;
  // A single quote inside the eval'd command: '\'' (older) or '"'"' (2026-12).
  return argv
    .slice(start + EVAL_OPEN.length, end)
    .replaceAll("'\\''", "'")
    .replaceAll(`'"'"'`, "'");
}

/** A holder's command line, bounded. Unreadable means no command, never an unknown scan. */
async function wrapperCommand(
  base: string,
): Promise<WrapperCommand | undefined> {
  const opened = await settle(open(join(base, "cmdline"), "r"));
  if (opened.isErr()) return undefined;
  await using handle = opened.value;
  const buffer = Buffer.alloc(CMDLINE_LIMIT);
  const read = await settle(handle.read(buffer, 0, buffer.length, 0));
  if (read.isErr()) return undefined;
  return commandFromWrapper(
    buffer.toString("utf8", 0, read.value.bytesRead).replaceAll("\0", " "),
  );
}

/**
 * One descriptor of a same-UID process. A descriptor is a holder only when its
 * target is a file directly under this session's task directory and it is open
 * for writing; the task directory itself is never listed.
 */
async function inspectFd(
  pid: string,
  base: string,
  fd: string,
  taskDir: string,
  found: Map<string, WrapperCommand | undefined>,
): Promise<Verdict> {
  const where = `pid ${pid} fd ${fd}`;
  const target = await settle(readlink(join(base, "fd", fd)));
  if (target.isErr()) return skippable(target.error, `${where} readlink`);
  if (!target.value.startsWith(`${taskDir}/`)) return fine;
  const name = target.value.slice(taskDir.length + 1);
  if (!TASK_FILE.test(name)) return fine;
  const opened = await settle(open(join(base, "fdinfo", fd), "r"));
  if (opened.isErr()) return skippable(opened.error, `${where} fdinfo`);
  await using handle = opened.value;
  const buffer = Buffer.alloc(FDINFO_LIMIT);
  const read = await settle(handle.read(buffer, 0, buffer.length, 0));
  if (read.isErr()) return skippable(read.error, `${where} fdinfo`);
  if (read.value.bytesRead === buffer.length)
    return broken(`${where} fdinfo over ${FDINFO_LIMIT} bytes`);
  const info = buffer.toString("utf8", 0, read.value.bytesRead);
  const flags = /^flags:\s+([0-7]+)/mu.exec(info)?.[1];
  if (flags === undefined) return broken(`${where} fdinfo has no flags`);
  // A read-only holder does not make a row.
  if ((Number.parseInt(flags, 8) & 3) === 0) return fine;
  // Only the wrapper's argv carries the command; other holders add none.
  const command = await wrapperCommand(base);
  found.set(name, found.get(name) ?? command);
  return fine;
}

/** Scans one /proc entry. Only same-UID processes are inspected. */
async function scanProcess(
  pid: string,
  proc: string,
  uid: number,
  taskDir: string,
  found: Map<string, WrapperCommand | undefined>,
): Promise<Verdict> {
  const base = join(proc, pid);
  const owner = await settle(stat(base));
  if (owner.isErr()) return skippable(owner.error, `pid ${pid}`);
  if (owner.value.uid !== uid) return fine;
  const listed = await settle(entries(join(base, "fd"), FD_LIMIT));
  if (listed.isErr()) return skippable(listed.error, `pid ${pid} fd listing`);
  // Over FD_LIMIT: skipped, a documented blind spot rather than an unknown scan; see README.
  const fds = listed.value;
  if (fds === undefined) return fine;
  const verdicts = await Promise.all(
    fds
      .filter((fd) => /^\d+$/u.test(fd))
      .map((fd) => inspectFd(pid, base, fd, taskDir, found)),
  );
  return verdicts.find((verdict) => verdict.isErr()) ?? fine;
}

/** The row for one running task, or `ok` without a row when the file finished before its stat. */
async function rowOf(
  taskDir: string,
  name: string,
  command: WrapperCommand | undefined,
  now: number,
): Promise<Result<ShellRow | undefined, ScanBroken>> {
  const stated = await settle(stat(join(taskDir, name)));
  if (stated.isErr()) {
    if (gone(stated.error)) return Result.ok(undefined);
    return broken(`${name} unreadable: ${code(stated.error)}`);
  }
  const birth = stated.value.birthtimeMs;
  const age = ageMs(birth, now);
  if (!Number.isFinite(birth) || birth <= 0 || age === undefined)
    return broken(`${name} has no usable birth time`);
  const row: ShellRow = {
    id: name.slice(0, -7),
    seconds: Math.floor(age / 1000),
  };
  if (command === UNRECOGNIZED_WRAPPER) row.commandUnrecognized = true;
  else if (command !== undefined) row.command = command;
  return Result.ok(row);
}

/** A transcript line recording that a Bash tool_use started background task `backgroundTaskId`. */
const BackgroundResultLine = z.object({
  toolUseResult: z.object({ backgroundTaskId: z.string() }),
  message: z.object({
    content: z.array(
      z.object({ type: z.string(), tool_use_id: z.string().optional() }),
    ),
  }),
});
/** A transcript line holding tool_use blocks and their descriptions. */
const ToolUseLine = z.object({
  message: z.object({
    content: z.array(
      z.object({
        type: z.string(),
        id: z.string().optional(),
        input: z.object({ description: z.string().optional() }).optional(),
      }),
    ),
  }),
});

/**
 * The description of each listed background task, from the last TRANSCRIPT_TAIL bytes of the
 * session transcript: the tool_result that names the task (`toolUseResult.backgroundTaskId`)
 * points at its tool_use, whose `input.description` is the label. A task whose start is outside
 * the tail, or an unreadable transcript, simply has no description.
 */
export async function shellDescriptions(
  transcriptPath: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (ids.length === 0) return found;
  const file = Bun.file(transcriptPath);
  const text = await settle(
    file.slice(Math.max(0, file.size - TRANSCRIPT_TAIL)).text(),
  );
  if (text.isErr()) return found;
  const lines = text.value.split("\n");
  const taskOfToolUse = new Map<string, string>();
  for (const line of lines) {
    if (!line.includes('"backgroundTaskId"')) continue;
    const parsed = jsonOf(BackgroundResultLine).safeParse(line);
    if (!parsed.success) continue;
    const task = parsed.data.toolUseResult.backgroundTaskId;
    if (!ids.includes(task)) continue;
    const use = parsed.data.message.content.find(
      (block) => block.type === "tool_result",
    )?.tool_use_id;
    if (use !== undefined) taskOfToolUse.set(use, task);
  }
  if (taskOfToolUse.size === 0) return found;
  for (const line of lines) {
    if (!line.includes('"tool_use"')) continue;
    if (![...taskOfToolUse.keys()].some((use) => line.includes(use))) continue;
    const parsed = jsonOf(ToolUseLine).safeParse(line);
    if (parsed.success)
      collectDescriptions(parsed.data.message.content, taskOfToolUse, found);
  }
  return found;
}

/** This session's remembered shell descriptions, keyed by task id. */
function descriptionCachePath(session: string): string {
  return join(
    process.env["HOME"] ?? "",
    ".cache/claude/statusline/shell-descriptions",
    `${session}.json`,
  );
}

/** Age after which a shell with no description in the transcript is remembered as having none. */
const NO_DESCRIPTION_AFTER_S = 30;

const DescriptionCache = jsonOf(z.record(z.string(), z.string()));

/**
 * Descriptions for the running shells, reading the transcript only for ids not seen before.
 * A shell's description never changes while it runs, and the transcript tail read cost about
 * 50 ms of a 420 ms render (2026-12-08 profile), once per render per session. The cache keeps
 * only the ids still running, so it stays as small as the shell list.
 */
async function rememberedDescriptions(
  cachePath: string,
  transcriptPath: string,
  rows: readonly ShellRow[],
): Promise<Map<string, string>> {
  const ids = rows.map((row) => row.id);
  const read = await settle(readFile(cachePath, "utf8"));
  const parsed = read.isOk()
    ? DescriptionCache.safeParse(read.value)
    : undefined;
  const known = new Map(Object.entries(parsed?.data ?? {}));
  const missing = ids.filter((id) => !known.has(id));
  const fresh =
    missing.length === 0
      ? new Map<string, string>()
      : await shellDescriptions(transcriptPath, missing);
  // "" remembers a searched id that has no description, so it is not searched again. A shell
  // younger than NO_DESCRIPTION_AFTER_S is not: its tool_result may not be in the transcript yet.
  const remembered = new Map<string, string>();
  for (const row of rows) {
    const label = known.get(row.id) ?? fresh.get(row.id);
    if (label !== undefined) remembered.set(row.id, label);
    else if (row.seconds >= NO_DESCRIPTION_AFTER_S) remembered.set(row.id, "");
  }
  const unchanged =
    remembered.size === known.size &&
    [...remembered.keys()].every((id) => known.has(id));
  if (!unchanged) {
    // Best effort: a cache that cannot be written only means the next render reads again.
    const temp = `${cachePath}.${process.pid}.tmp`;
    await settle(
      mkdir(dirname(cachePath), { recursive: true })
        .then(() =>
          writeFile(temp, JSON.stringify(Object.fromEntries(remembered))),
        )
        .then(() => rename(temp, cachePath)),
    );
  }
  return new Map([...remembered].filter(([, label]) => label !== ""));
}

/** Records the one-line description of every tool_use block that started a wanted task. */
function collectDescriptions(
  blocks: z.output<typeof ToolUseLine>["message"]["content"],
  taskOfToolUse: ReadonlyMap<string, string>,
  found: Map<string, string>,
): void {
  for (const block of blocks) {
    const task =
      block.type === "tool_use" && block.id !== undefined
        ? taskOfToolUse.get(block.id)
        : undefined;
    const description = block.input?.description
      ?.replaceAll(/\s+/gu, " ")
      .trim();
    if (task !== undefined && description !== undefined && description !== "")
      found.set(task, description);
  }
}

/**
 * Running shells: the same-UID processes holding a session task output file open
 * for writing, found from the bounded /proc scan. The task directory is not listed,
 * so its size cannot hide a running shell. Every unknown carries its reason.
 */
export async function scanShells(
  cwd: string | undefined,
  session: string | undefined,
  options: {
    proc?: string;
    /** Most /proc entries the scan reads; one more makes the scan unknown. */
    pidLimit?: number;
    temp?: string;
    uid?: number;
    now?: number;
    projectDir?: string | undefined;
    transcriptPath?: string | undefined;
    /** Where this session's shell descriptions are remembered (tests pass a temp file). */
    descriptionCache?: string;
  } = {},
): Promise<ShellScan> {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) return unknown("no process uid");
  if (cwd === undefined) return unknown("session cwd unknown");
  if (session === undefined) return unknown("session id unknown");
  if (!/^[a-zA-Z0-9-]+$/u.test(session))
    return unknown("session id has characters outside [a-zA-Z0-9-]");
  const proc = options.proc ?? "/proc";
  // Claude Code names the task directory after the project root, not the shell's directory.
  const root =
    options.projectDir !== undefined && options.projectDir !== ""
      ? options.projectDir
      : cwd;
  const slug = root.replaceAll(/[^a-zA-Z0-9]/gu, "-");
  const taskDir = join(
    options.temp ?? tmpdir(),
    `claude-${uid}`,
    slug,
    session,
    "tasks",
  );
  const work = async (): Promise<ShellScan> => {
    // Existence only: the directory is never listed, so its size cannot hide a shell.
    const tasks = await settle(stat(taskDir));
    // Claude Code creates the directory with the session's first background shell, so a new
    // session has none. With no directory, no process can hold an output file inside it:
    // that is a known zero, not an unreadable scan.
    if (tasks.isErr() && code(tasks.error) === "ENOENT")
      return { kind: "known", rows: [] };
    if (tasks.isErr())
      return unknown(`tasks dir unreadable: ${code(tasks.error)}`);
    const limit = options.pidLimit ?? PID_LIMIT;
    const listed = await settle(entries(proc, limit));
    if (listed.isErr())
      return unknown(`/proc unreadable: ${code(listed.error)}`);
    if (listed.value === undefined)
      return unknown(`/proc has more than ${limit} entries`);
    const pids = listed.value.filter((name) => /^\d+$/u.test(name));
    const found = new Map<string, WrapperCommand | undefined>();
    for (let offset = 0; offset < pids.length; offset += 32) {
      const verdicts = await Promise.all(
        pids
          .slice(offset, offset + 32)
          .map((pid) => scanProcess(pid, proc, uid, taskDir, found)),
      );
      const failure = verdicts
        .flatMap((verdict) => (verdict.isErr() ? [verdict.error.message] : []))
        .at(0);
      if (failure !== undefined) return unknown(failure);
    }
    const now = options.now ?? Temporal.Now.instant().epochMilliseconds;
    const rows: ShellRow[] = [];
    for (const [name, command] of found) {
      const next = await rowOf(taskDir, name, command, now);
      if (next.isErr()) return unknown(next.error.message);
      if (next.value !== undefined) rows.push(next.value);
    }
    // Descriptions are a label only: a missing one never turns the scan unknown.
    const descriptions =
      rows.length > 0 && options.transcriptPath !== undefined
        ? await rememberedDescriptions(
            options.descriptionCache ?? descriptionCachePath(session),
            options.transcriptPath,
            rows,
          )
        : new Map<string, string>();
    return {
      kind: "known",
      rows: rows
        .map((row) => {
          const description = descriptions.get(row.id);
          return description === undefined
            ? row
            : Object.assign(row, { description });
        })
        .toSorted((a, b) => b.seconds - a.seconds),
    };
  };
  return work().catch((error: unknown) =>
    unknown(`scan failed: ${errorMessage(error)}`),
  );
}

const cells = (text: string) => Array.from(text).length;

/** `/abs/dir/name` becomes `name`, keeping shell quotes; other tokens are unchanged. */
function shortenToken(token: string): string {
  const match = /^(["']?)((?:~)?\/.*?)(["']?)$/u.exec(token);
  if (match === null) return token;
  const path = (match[2] ?? "").replace(/\/+$/u, "");
  const name = basename(path);
  return name === "" || name === "/" ? token : `${match[1]}${name}${match[3]}`;
}

/**
 * Compact a command for one row: whole tokens only, absolute paths reduced to
 * their basename, and a trailing " …" when tokens were dropped. Undefined when
 * even the first token does not fit, so the caller omits the command.
 */
export function compactCommand(
  command: string,
  budget: number,
): string | undefined {
  const tokens = command
    .split(/\s+/u)
    .filter((token) => token !== "")
    .map((token) => shortenToken(token));
  if (tokens.length === 0) return undefined;
  const whole = tokens.join(" ");
  if (cells(whole) <= budget) return whole;
  let kept = 0;
  let length = 0;
  for (const token of tokens) {
    const next = kept === 0 ? cells(token) : length + 1 + cells(token);
    // Reserve room for " …" while tokens remain after this one.
    const reserve = kept + 1 < tokens.length ? 2 : 0;
    if (next + reserve > budget) break;
    length = next;
    kept += 1;
  }
  if (kept === 0) return undefined;
  return `${tokens.slice(0, kept).join(" ")} …`;
}

/** `value` in at most `width` cells, ending in "…" when cut. */
function fitDisplay(value: string, width: number): string {
  if (Bun.stringWidth(value) <= width) return value;
  return `${truncateDisplay(value, width - 1)}…`;
}

/**
 * One line per running shell, identified by task id, elapsed time and the description the
 * agent gave it. `columns` bounds the description and the command to the row width.
 */
export function shellLines(scan: ShellScan, columns?: number): string {
  if (scan.kind === "unknown") return `shells: unknown (${scan.reason})`;
  const width = columns ?? DEFAULT_COLUMNS;
  // Align the rows as columns: ids left-aligned, ages right-aligned, descriptions padded, so every
  // "│" lines up (12m59s over 2m15s). Ids and ages are ASCII, so string length is cell width.
  const ages = scan.rows.map((row) => dur(row.seconds));
  const idWidth = Math.max(0, ...scan.rows.map((row) => row.id.length));
  const ageWidth = Math.max(0, ...ages.map((age) => age.length));
  // "sh_" + id + " " + age, then " " + description, leaving room for " │ working".
  const baseWidth = 3 + idWidth + 1 + ageWidth;
  const budget = Math.min(
    DESCRIPTION_CELLS,
    width - baseWidth - 1 - SHELL_STATE_CELLS,
  );
  const labels = scan.rows.map((row) =>
    row.description === undefined || budget < DESCRIPTION_MIN_CELLS
      ? ""
      : fitDisplay(row.description, budget),
  );
  const labelWidth = Math.max(
    0,
    ...labels.map((label) => Bun.stringWidth(label)),
  );
  return scan.rows
    .map((row, index) => {
      const base = `sh_${row.id.padEnd(idWidth)} ${(ages[index] ?? "").padStart(ageWidth)}`;
      const prefix =
        labelWidth === 0
          ? base
          : `${base} ${roles.secondary(padDisplay(labels[index] ?? "", labelWidth))}`;
      // Same shape as a worker row ("│ working · <activity>"): a running shell's activity is its command.
      const room = width - Bun.stringWidth(prefix);
      if (room < SHELL_STATE_CELLS) return prefix;
      const lead = `${prefix} ${DIM}│${RST} ${DIM}working${RST}`;
      if (row.commandUnrecognized === true)
        return `${prefix} ${DIM}│${RST} ${DIM}working ·${RST} $ ${roles.value("?", pctColor(70))} ${roles.secondary("(Claude Code wrapper not recognized)")}`;
      if (row.command === undefined) return lead;
      const command = compactCommand(row.command, room - SHELL_ACTIVITY_CELLS);
      return command === undefined
        ? lead
        : `${prefix} ${DIM}│${RST} ${DIM}working ·${RST} $ ${command}`;
    })
    .join("\n");
}
