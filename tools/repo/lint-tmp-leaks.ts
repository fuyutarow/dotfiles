// TESTS-OWN-TMP: no dotfiles test leaves anything in its temp directory.
// NEW-EXECUTABLE-REFUSED: no test writes a new executable without saying why.
import { ending } from "@dotfiles/shared/src/program.ts";
import { fileFailure, type FileFailure } from "@dotfiles/shared/src/files.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "cleye";
import { Result } from "@dotfiles/shared/src/result.ts";
import { RUN_DIR_ENV } from "@dotfiles/shared/src/test-tmp.ts";

export const SYSTEM_TMP = "/tmp";
const PROBE_TEST = "tools/shared/tests/test-tmp.test.ts";
const SETTLE_ROUNDS = 4;
const SETTLE_MS = 250;
const TEST_GLOBS = ["**/*.test.ts", "**/tests/**/*.ts"];
const UNSCANNED = new Set(["node_modules", "archives"]);
const WRITER =
  "(?:mkdtemp|mkdtempSync|mkdir|mkdirSync|writeFile|writeFileSync|appendFile|appendFileSync|copyFile|copyFileSync|symlink|symlinkSync|rename|renameSync|Bun\\.write)";
const LITERAL_TMP = "[\"'`]/(?:var/tmp|tmp|dev/shm)(?:[/\"'`])";
const LEAK = new RegExp(
  `\\b${WRITER}\\(\\s*(?:join\\(\\s*)?${LITERAL_TMP}`,
  "u",
);

/** An absent folder holds nothing; one that cannot be listed is a failure, so the leak check does not pass. */
async function topLevel(dir: string): Promise<Result<string[], FileFailure>> {
  const listing = await Result.tryPromise({
    try: () => readdir(dir),
    catch: fileFailure(dir),
  });
  if (listing.isOk()) return Result.ok(listing.value.toSorted());
  return listing.error._tag === "FileAbsent"
    ? Result.ok([])
    : Result.err(listing.error);
}

export function newEntries(before: string[], after: string[]): string[] {
  const known = new Set(before);
  return after.filter((name) => !known.has(name));
}

async function ownedByMe(path: string): Promise<boolean> {
  const statResult = await Result.tryPromise({
    try: () => stat(path),
    catch: fileFailure(path),
  });
  const uid = process.getuid?.();
  // An entry whose owner cannot be read may be ours, so it is reported.
  if (statResult.isErr()) return statResult.error._tag === "FileUnusable";
  return uid === undefined || statResult.value.uid === uid;
}

function exempt(lines: string[], index: number, marker: string): boolean {
  const reason = new RegExp(`\\b${marker}:\\s*\\S`, "u");
  for (let i = index - 1; i >= 0 && /^\s*\/\//u.test(lines[i] ?? ""); i--) {
    if (reason.test(lines[i] ?? "")) return true;
  }
  return false;
}

// Strings and comments are matched whole, so that a bracket or comma inside one does not count.
const CODE_TOKEN =
  /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[()[\]{},]/gu;

const nesting = (part: string): number => {
  if (part === "(" || part === "[" || part === "{") return 1;
  return part === ")" || part === "]" || part === "}" ? -1 : 0;
};

/** The top-level arguments of the call whose `(` is just before `from`. */
function argumentsAt(text: string, from: number): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = from;
  for (const m of text.slice(from).matchAll(CODE_TOKEN)) {
    const [part] = m;
    const at = from + m.index;
    const ends = depth === 0 && (part === "," || part === ")");
    if (!ends) {
      depth = Math.max(0, depth + nesting(part));
      continue;
    }
    found.push(text.slice(start, at).trim());
    start = at + 1;
    if (part === ")") break;
  }
  return found.filter((argument) => argument !== "");
}

/** The call that holds the position `at`: its name and where it starts. */
function enclosingCall(
  text: string,
  at: number,
): { name: string; start: number } | undefined {
  let depth = 0;
  const brackets = [...text.slice(0, at).matchAll(/[()]/gu)].toReversed();
  for (const { 0: bracket, index } of brackets) {
    if (bracket === "(" && depth === 0) {
      const name = /[\w$.]*$/u.exec(text.slice(0, index))?.[0] ?? "";
      return { name, start: index - name.length };
    }
    depth += bracket === ")" ? 1 : -1;
  }
  return undefined;
}

const executable = (code: string): boolean =>
  [...code.matchAll(/\b0o([0-7]+)/gu)].some(
    ([, digits]) => (Number.parseInt(digits ?? "", 8) & 0o111) !== 0,
  );

/** `code` as a regular expression source that matches it however it is wrapped. */
const flexible = (code: string): string =>
  (code.match(/\w+|[^\w\s]/gu) ?? [])
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/u, "\\$&"))
    .join("\\s*");

/** A folder is what this file makes with mkdir or mkdtemp and never writes as a file. */
function isFolder(text: string, target: string): boolean {
  const name = flexible(target);
  const made = new RegExp(
    `\\bmkdir(?:Sync)?\\(\\s*${name}\\s*[,)]|(?<![\\w$.])${name}\\s*=\\s*(?:await\\s+)?mkdtemp(?:Sync)?\\(`,
    "u",
  );
  const written = new RegExp(
    `(?:\\bwriteFile(?:Sync)?|\\bBun\\.write)\\(\\s*${name}\\s*,`,
    "u",
  );
  return made.test(text) && !written.test(text);
}

/** Where `text` gives something other than a folder an executable mode: the mode, and the call that holds it. */
function executableModes(text: string): { at: number; start: number }[] {
  const chmods = [...text.matchAll(/\bl?chmod(?:Sync)?\(/gu)].flatMap((m) => {
    const [target, mode] = argumentsAt(text, m.index + m[0].length);
    return target !== undefined &&
      mode !== undefined &&
      executable(mode) &&
      !isFolder(text, target)
      ? [{ at: m.index, start: m.index }]
      : [];
  });
  const options = [...text.matchAll(/\bmode:\s*0o[0-7]+/gu)].flatMap((m) => {
    const call = enclosingCall(text, m.index);
    return executable(m[0]) && !/\bmkdir(?:Sync)?$/u.test(call?.name ?? "")
      ? [{ at: m.index, start: call?.start ?? m.index }]
      : [];
  });
  return [...chmods, ...options];
}

export function staticFindings(path: string, text: string): string[] {
  const lines = text.split("\n");
  const leaks = lines.flatMap((line, index) =>
    LEAK.test(line) && !exempt(lines, index, "tmp-ok")
      ? [
          `${path}:${index + 1}: writes under a literal system temp path; use mkdtemp(join(tmpdir(), …)) so the test preload's TMPDIR owns it`,
        ]
      : [],
  );
  const breaks = [...text.matchAll(/\n/gu)].map((m) => m.index);
  const lineOf = (at: number): number =>
    breaks.findLastIndex((end) => end < at) + 2;
  const modes = executableModes(text).flatMap(({ at, start }) =>
    [at, start].some((p) => exempt(lines, lineOf(p) - 1, "executable-ok"))
      ? []
      : [
          `${path}:${lineOf(at)}: gives a file an executable mode, and macOS checks each new executable at its first launch; use standIn() of tools/shared/src/stand-in.ts, or write \`// executable-ok: <reason>\` in the comment above`,
        ],
  );
  return [...leaks, ...modes];
}

async function testFiles(root: string, pattern: string): Promise<string[]> {
  const found = await Array.fromAsync(
    new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: true }),
  );
  return found.filter(
    (path) => !path.split("/").some((part) => UNSCANNED.has(part)),
  );
}

export async function lintStatic(root: string): Promise<string[]> {
  const paths = new Set(
    (
      await Promise.all(TEST_GLOBS.map((pattern) => testFiles(root, pattern)))
    ).flat(),
  );
  const findings = await Promise.all(
    [...paths].toSorted().map(async (path) => {
      const text = await Result.tryPromise({
        try: () => readFile(join(root, path), "utf8"),
        catch: fileFailure(join(root, path)),
      });
      if (text.isOk()) return staticFindings(path, text.value);
      return text.error._tag === "FileAbsent"
        ? []
        : [`${path}: cannot be scanned: ${text.error.message}`];
    }),
  );
  return findings.flat();
}

export async function leakedBy(
  root: string,
  run: () => Promise<void>,
): Promise<string[]> {
  const before = await topLevel(root);
  await run();
  const after = await topLevel(root);
  if (before.isErr() || after.isErr())
    return [before, after].flatMap((listing) =>
      listing.isErr() ? [`cannot list ${root}: ${listing.error.message}`] : [],
    );
  let fresh = newEntries(before.value, after.value);
  for (let round = 0; round < SETTLE_ROUNDS && fresh.length > 0; round++) {
    await Bun.sleep(SETTLE_MS);
    const previous = fresh;
    const settled = await topLevel(root);
    if (settled.isErr())
      return [`cannot list ${root}: ${settled.error.message}`];
    fresh = newEntries(before.value, settled.value).filter((name) =>
      previous.includes(name),
    );
  }
  const owned = await Promise.all(
    fresh.map(async (name) =>
      (await ownedByMe(join(root, name))) ? name : undefined,
    ),
  );
  return owned.filter((name) => name !== undefined);
}

export type Probe = {
  readonly command?: string[];
  readonly ambientTmp?: string;
};

async function spawnAndCapture(
  command: string[],
  options: {
    cwd: string;
    env?: Record<string, string | undefined>;
    timeout: number;
  },
): Promise<{ exitCode: number; stderr: string }> {
  const { timeout, ...rest } = options;
  const { code, stderr } = await ending(command, {
    ...rest,
    timeoutMs: timeout,
  });
  return { exitCode: code, stderr };
}

export async function probeProblems(
  root: string,
  options: Probe = {},
): Promise<string[]> {
  const command = options.command ?? ["bun", "test", PROBE_TEST];
  const ambientTmp = options.ambientTmp ?? tmpdir();
  const privateTmp = await mkdtemp(join(ambientTmp, "lint-tmp-probe-"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    TMPDIR: privateTmp,
  };
  delete env[RUN_DIR_ENV];
  const runProbe = async (): Promise<string[]> => {
    let result: { exitCode: number | null; stderr: string } | undefined;
    const leaked = await leakedBy(privateTmp, async () => {
      result = await spawnAndCapture(command, {
        cwd: root,
        env,
        timeout: 120_000,
      });
    });
    const problems = leaked.map(
      (name) =>
        `${join(privateTmp, name)}: new top-level entry left by the probe`,
    );
    if (result?.exitCode !== 0) {
      const stderr =
        result?.stderr.trim().split("\n").slice(-5).join("\n") ?? "";
      problems.push(
        `probe \`${command.join(" ")}\` exited ${result?.exitCode ?? "unknown"}${stderr === "" ? "" : `\n${stderr}`}`,
      );
    }
    return problems;
  };
  const outcome = await Promise.try(runProbe).then(
    (value): { kind: "ok"; value: string[] } => ({ kind: "ok", value }),
    (error: unknown): { kind: "err"; error: unknown } => ({
      kind: "err",
      error,
    }),
  );
  await rm(privateTmp, { recursive: true, force: true });
  return outcome.kind === "ok"
    ? outcome.value
    : [`probe failed: ${String(outcome.error)}`];
}

export async function lintTmpLeaks(
  root: string,
  options: Probe = {},
): Promise<string[]> {
  return [...(await lintStatic(root)), ...(await probeProblems(root, options))];
}

function report(problems: string[]): number {
  if (problems.length === 0) {
    process.stdout.write("OK: tests leave nothing in /tmp\n");
    return 0;
  }
  for (const problem of problems) process.stderr.write(`FAIL: ${problem}\n`);
  return 1;
}

async function runAround(command: string[]): Promise<number> {
  let code = 1;
  const leaked = await leakedBy(SYSTEM_TMP, async () => {
    const ran = await spawnAndCapture(command, {
      cwd: process.cwd(),
      timeout: 3_600_000,
    });
    code = ran.exitCode;
  });
  const leakCode = report(
    leaked.map((name) => `${join(SYSTEM_TMP, name)}: new top-level entry`),
  );
  return code === 0 ? leakCode : code;
}

if (import.meta.main) {
  const argv = cli({
    name: "lint-tmp-leaks",
    strictFlags: true,

    help: {
      description:
        "Fail when tests leak temp entries. No arguments: static scan + private TMPDIR preload probe. After `--`: run that command and fail on any new /tmp top-level entry.",
      usage: "lint-tmp-leaks [-- <command> [args…]]",
    },
    parameters: ["--", "[command...]"],
  });
  const command = argv._.command;
  process.exitCode =
    command.length === 0
      ? report(await lintTmpLeaks(REPO_ROOT))
      : await runAround(command);
}
