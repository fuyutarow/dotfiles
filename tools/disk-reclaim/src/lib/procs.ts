import {
  appendFileSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { consola } from "consola";
import { basename, join, resolve } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { z } from "@dotfiles/shared/src/zod.ts";

type ProcResult<T> = Result<T, ProcReadRefused>;
export type OpenPath = { pid: number; via: string; path: string };
export type OpenPaths = { open: OpenPath[]; unknown: string[] };
export type ProcFs = {
  readText: (path: string) => string | Error;
  readlink: (path: string) => string | Error;
  readdir: (path: string) => string[] | Error;
  uid: (path: string) => number | Error;
  stat: (path: string) => { uid: number; mode: number } | Error;
};
export const procFs: ProcFs = {
  readText: (path) => readFileSync(path, "utf8"),
  readlink: readlinkSync,
  readdir: readdirSync,
  uid: (path) => statSync(path).uid,
  stat: (path) => {
    const value = statSync(path);
    return { uid: value.uid, mode: value.mode };
  },
};
export type ProcOptions = {
  diagnostics?: (summary: string, details: string[]) => void;
  procRoot?: string;
  uid?: number;
  ignoreUnreadableProcs?: readonly string[];
  fs?: ProcFs;
};
export const resolveProcRoot = (root?: string): string =>
  root ??
  process.env["RECLAIM_UNIT_PROC_ROOT"] ??
  process.env["RECLAIM_TEST_PROC_ROOT"] ??
  "/proc";
export type ProcessSnapshot = {
  openPaths: (dir: string) => OpenPaths;
};
const errorCode = (error: unknown): string | undefined => {
  const parsed = z.object({ code: z.string().optional() }).safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
};
const gone = (error: unknown): boolean =>
  ["ENOENT", "ESRCH"].includes(errorCode(error) ?? "");
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
/** A /proc read was refused; the code tells an ended process from a hidden one. */
class ProcReadRefused extends TaggedError("ProcReadRefused")<{
  code: string | undefined;
  message: string;
}> {}
const refusedRead = (cause: unknown): ProcReadRefused =>
  new ProcReadRefused({ code: errorCode(cause), message: message(cause) });
const procResult = <T>(operation: () => Awaited<T> | Error): ProcResult<T> =>
  Result.try<T | Error, ProcReadRefused>({
    try: () => operation(),
    catch: refusedRead,
  }).andThen((value): ProcResult<T> =>
    value instanceof Error ? Result.err(refusedRead(value)) : Result.ok(value),
  );
const cleaned = (path: string): string => path.replace(/ \(deleted\)$/u, "");
const expectedUnreadableNames = [
  "systemd", // systemd --user runs as the session owner and may be non-dumpable.
  "sudo", // sudo crosses a privilege boundary before dropping elevated credentials.
  "su", // su crosses a privilege boundary before changing user identity.
  "polkitd", // The system polkit daemon runs with a different privilege context.
  "sshd", // OpenSSH sshd uses privilege separation for authenticated sessions.
  "sshd-session", // OpenSSH 9.8+ uses this per-connection session process.
  "ssh-agent", // It is setgid, so the kernel hides its files from its own user.
  "(sd-pam)", // systemd's PAM session monitor can be non-dumpable under procfs.
];
const under = (path: string, dir: string): boolean =>
  path === dir || path.startsWith(`${dir}/`);
type ProcStat = { state: string; starttime: string };
const processStat = (text: string): ProcStat | undefined => {
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/u);
  const state = fields[0];
  const starttime = fields[19];
  return state === undefined || starttime === undefined
    ? undefined
    : { state, starttime };
};
function traceUnknown(
  item: { uid: number | undefined; detail: string },
  root: string,
  fs: ProcFs,
): void {
  const pid = /pid (\d+)/u.exec(item.detail)?.[1];
  if (pid === undefined) {
    consola.error(`proc scan unknown uid=${item.uid}: ${item.detail}`);
    return;
  }
  const base = join(root, pid);
  const comm = procResult<string>(() => fs.readText(join(base, "comm")));
  const stat = procResult<string>(() => fs.readText(join(base, "stat")));
  const cwd = procResult<string>(() => fs.readlink(join(base, "cwd")));
  appendFileSync(
    "/dev/shm/lx7-trace.txt",
    `uid=${item.uid} pid=${pid} comm=${comm.isOk() ? comm.value.trim() : "unavailable"} state=${stat.isOk() ? (processStat(stat.value)?.state ?? "malformed") : "unavailable"} cwd=${cwd.isOk() ? cwd.value : "unavailable"} fact=${item.detail}\n`,
  );
}

const eaccesIdentity = (base: string, fs: ProcFs): string => {
  const comm = procResult<string>(() => fs.readText(join(base, "comm")));
  const exe = procResult<string>(() => fs.readlink(join(base, "exe")));
  const stat = procResult<string>(() => fs.readText(join(base, "stat")));
  const status = procResult<string>(() => fs.readText(join(base, "status")));
  const state = stat.isOk()
    ? (processStat(stat.value)?.state ?? "malformed")
    : "unavailable";
  const uidLine = status.isOk()
    ? (/^Uid:.*$/mu.exec(status.value)?.[0] ?? "unavailable")
    : "unavailable";
  return `comm=${comm.isOk() ? comm.value.trim() : "unavailable"} exe=${exe.isOk() ? cleaned(exe.value) : "unavailable"} state=${state} uid_line=${uidLine}`;
};

/** Only an EACCES on proc facts of an exactly allowlisted process is exempt. */
export function ignoreUnreadableProcess(
  error: unknown,
  base: string,
  names: readonly string[],
  fs: ProcFs,
): boolean {
  if (errorCode(error) !== "EACCES" || names.length === 0) return false;
  const comm = procResult<string>(() => fs.readText(join(base, "comm")));
  if (comm.isOk() && names.includes(comm.value.trim())) return true;
  const exe = procResult<string>(() => fs.readlink(join(base, "exe")));
  return exe.isOk() && names.includes(basename(cleaned(exe.value)));
}

/** One same-uid scan supplies open-path evidence. */
export function collectProcesses(options: ProcOptions = {}): ProcessSnapshot {
  const root = resolveProcRoot(options.procRoot);
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const fs = options.fs ?? procFs;
  const allow = options.ignoreUnreadableProcs ?? [];
  const paths: OpenPath[] = [];
  const pathUnknown: { uid: number | undefined; detail: string }[] = [];
  const expectedFailures: string[] = [];
  const initialStats = new Map<number, ProcResult<ProcStat>>();
  const eaccesOutcomes = new Map<
    number,
    "gone" | "ignored" | "expected" | "unknown"
  >();
  const names = procResult<string[]>(() => fs.readdir(root));
  if (names.isErr())
    pathUnknown.push({
      uid: undefined,
      detail: `process scan unavailable: ${root}: ${message(names.error)}`,
    });
  for (const name of names.unwrapOr([])) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    const base = join(root, name);
    const owner = procResult<number>(() => fs.uid(base));
    // Only a process positively identified as ours can affect the verdict.
    if (owner.isErr()) continue;
    if (owner.value !== uid) continue;
    const initialStat = procResult<ProcStat>(() => {
      const text = fs.readText(join(base, "stat"));
      if (text instanceof Error) return text;
      const value = processStat(text);
      return value ?? refusedRead(`pid ${pid}: missing proc stat fields`);
    });
    initialStats.set(pid, initialStat);
    if (initialStat.isOk() && initialStat.value.state === "Z") continue;
    const sameUidEacces = (): "gone" | "ignored" | "expected" | "unknown" => {
      const cached = eaccesOutcomes.get(pid);
      if (cached !== undefined) return cached;
      const before = initialStats.get(pid);
      let outcome: "gone" | "ignored" | "expected" | "unknown" = "unknown";
      if (before?.isOk() !== true) {
        eaccesOutcomes.set(pid, outcome);
        return outcome;
      }
      const current = procResult<ProcStat>(() => {
        const text = fs.readText(join(base, "stat"));
        if (text instanceof Error) return text;
        const value = processStat(text);
        return value ?? refusedRead(`pid ${pid}: missing proc stat fields`);
      });
      const matchesIdentity = (processNames: readonly string[]): boolean => {
        const comm = procResult<string>(() => fs.readText(join(base, "comm")));
        if (comm.isOk() && processNames.includes(comm.value.trim()))
          return true;
        const exe = procResult<string>(() => fs.readlink(join(base, "exe")));
        return (
          exe.isOk() && processNames.includes(basename(cleaned(exe.value)))
        );
      };
      if (current.isErr() && gone(current.error)) outcome = "gone";
      else if (current.isOk() && current.value.state === "Z") outcome = "gone";
      else if (
        current.isOk() &&
        current.value.starttime !== before.value.starttime
      )
        outcome = "gone";
      else if (current.isOk() && matchesIdentity(expectedUnreadableNames))
        outcome = "expected";
      else if (current.isOk() && matchesIdentity(allow)) outcome = "ignored";
      eaccesOutcomes.set(pid, outcome);
      return outcome;
    };
    const probe = <T>(
      via: string,
      read: () => Awaited<T> | Error,
      scope: "paths" | "none" = "paths",
    ): T | undefined => {
      const result = procResult<T>(read);
      if (result.isOk()) return result.value;
      const unreadable =
        errorCode(result.error) === "EACCES" ? sameUidEacces() : null;
      if (scope !== "none" && unreadable === "expected")
        expectedFailures.push(
          `pid ${pid} ${via}: ${message(result.error)} [expected-unreadable ${eaccesIdentity(base, fs)}]`,
        );
      if (
        scope !== "none" &&
        !gone(result.error) &&
        unreadable !== "gone" &&
        unreadable !== "ignored" &&
        unreadable !== "expected" &&
        (unreadable === null
          ? !ignoreUnreadableProcess(result.error, base, allow, fs)
          : true)
      )
        pathUnknown.push({
          uid: owner.value,
          detail: `pid ${pid} ${via}: ${message(result.error)} [${eaccesIdentity(base, fs)}]`,
        });
      return undefined;
    };
    const pathProbe = (via: string): void => {
      const path = probe(via, () => {
        const value = fs.readlink(join(base, via));
        return value instanceof Error ? value : cleaned(value);
      });
      if (path !== undefined && path.startsWith("/"))
        paths.push({ pid, via, path });
    };
    pathProbe("exe");
    pathProbe("cwd");
    const fds = probe("fd", () => fs.readdir(join(base, "fd")));
    for (const fd of fds ?? []) pathProbe(`fd/${fd}`);
    const maps = probe("maps", () => fs.readText(join(base, "maps"))) ?? "";
    const mappedPaths = maps.split("\n").flatMap((line) => {
      const [, encodedPath] =
        /^[\da-fA-F]+-[\da-fA-F]+\s+\S+\s+\S+\s+\S+\s+\d+\s+(\/.*)$/u.exec(
          line,
        ) ?? [];
      if (encodedPath === undefined) return [];
      const path = cleaned(
        encodedPath.replaceAll(/\\([0-7]{3})/gu, (_escape, octal: string) =>
          String.fromCodePoint(Number.parseInt(octal, 8)),
        ),
      );
      return path.startsWith("/") ? [path] : [];
    });
    paths.push(...mappedPaths.map((path) => ({ pid, via: "maps", path })));
  }
  if (process.env["RECLAIM_PROC_TRACE"] === "1" && pathUnknown.length > 0)
    pathUnknown.forEach((item) => {
      traceUnknown(item, root, fs);
    });
  const details = [
    ...new Set(
      pathUnknown.map(({ detail }) => detail).concat(expectedFailures),
    ),
  ];
  for (const summary of summarizeProcessFailures(details))
    options.diagnostics?.(summary, details);
  return {
    openPaths: (dir) => ({
      open: paths.filter((p) => under(p.path, resolve(dir))),
      unknown: pathUnknown.map(({ detail }) => detail),
    }),
  };
}

/** Presentation groups causes; the underlying unknown facts keep their safety meaning. */
export function summarizeProcessFailures(details: readonly string[]): string[] {
  const groups = new Map<
    string,
    { fds: number; probes: number; pids: Set<string>; expected: boolean }
  >();
  for (const detail of details) {
    const code =
      /\b(EACCES|EPERM|ENOENT|ESRCH)\b/u.exec(detail)?.[1] ?? "unavailable";
    const expected =
      code === "EACCES" && detail.includes("[expected-unreadable ");
    const key = `${code}${expected ? "; expected permission boundary (non-dumpable process)" : ""}`;
    const group = groups.get(key) ?? {
      fds: 0,
      probes: 0,
      pids: new Set<string>(),
      expected,
    };
    group.probes++;
    if (/ fd\/\d+:/u.test(detail)) group.fds++;
    const pid = /pid (\d+)/u.exec(detail)?.[1];
    if (pid !== undefined) group.pids.add(pid);
    groups.set(key, group);
  }
  return [...groups].map(
    ([cause, group]) =>
      `live-process scan: ${group.fds} fds (${group.probes} probes) in ${group.pids.size} processes unreadable (${cause}) — ${group.expected ? "expected, not a probe problem; excluded from in-use evidence, no effect on targets" : "treated as unknown; idle-dependent candidates remain ASK unless positive use proves KEEP"}`,
  );
}

export function processDecisionText(text: string): string {
  // Plan reasons must retain pid/comm/exe so the owner can identify unknown processes.
  return text;
}
