import { fileFailure } from "@dotfiles/shared/src/files.ts";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statfsSync,
} from "node:fs";
import { homedir } from "node:os";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";

export type Graveyard = { readonly label: string; readonly path: string };
export type RipRecord = {
  readonly time: number;
  readonly original: string;
  readonly destination: string;
};

// Doctor's declared safety ceiling; 10 GiB leaves room for recovery while catching runaway
// graveyards such as the 18 GiB tmpfs directory reported on r99-u26.
export const RIP_GRAVEYARD_MAX_BYTES = 10 * 1024 ** 3;
const TMPFS_MAGIC = 0x01021994n;
const RAMFS_MAGIC = 0x858458f6n;

export async function inspectRipGraveyard(
  path: string,
  timeoutMs = 40_000,
): Promise<{
  bytes: number;
  ramBacked: boolean;
  complete: boolean;
  timedOut: boolean;
  visited: number;
  elapsedMs: number;
}> {
  let bytes = 0;
  const started = Temporal.Now.instant().epochMilliseconds;
  const elapsed = (): number =>
    Temporal.Now.instant().epochMilliseconds - started;
  let visited = 0;
  let timedOut = false;
  const pending = existsSync(path) ? [path] : [];
  const inspect = async (entry: string): Promise<boolean> => {
    const stat = await lstat(entry, { bigint: true });
    visited += 1;
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      bytes += Number(stat.size);
      return false;
    }
    for (const child of await readdir(entry, { withFileTypes: true })) {
      const childPath = join(entry, child.name);
      if (child.isDirectory()) pending.push(childPath);
      else {
        bytes += Number((await lstat(childPath, { bigint: true })).size);
        visited += 1;
      }
      if (elapsed() >= timeoutMs) return true;
    }
    return false;
  };
  while (pending.length > 0) {
    if (elapsed() >= timeoutMs) {
      timedOut = true;
      break;
    }
    const entry = pending.pop();
    if (entry === undefined) break;
    timedOut = await inspect(entry);
    if (timedOut) break;
  }

  let filesystemPath = path;
  while (!existsSync(filesystemPath)) {
    const parent = dirname(filesystemPath);
    if (parent === filesystemPath) break;
    filesystemPath = parent;
  }
  const type = statfsSync(filesystemPath, { bigint: true }).type;
  return {
    bytes,
    ramBacked: type === TMPFS_MAGIC || type === RAMFS_MAGIC,
    complete: !timedOut && pending.length === 0,
    timedOut,
    visited,
    elapsedMs: elapsed(),
  };
}

export function graveyardCandidates(
  env: Record<string, string | undefined>,
  home = homedir(),
): Graveyard[] {
  const xdgData = env["XDG_DATA_HOME"] ?? join(home, ".local/share");
  const ripGraveyard = env["RIP_GRAVEYARD"];
  return [
    ...(ripGraveyard === undefined
      ? []
      : [{ label: "rip graveyard", path: ripGraveyard }]),
    { label: "XDG trash: files", path: join(xdgData, "Trash/files") },
    { label: "XDG trash: info", path: join(xdgData, "Trash/info") },
  ];
}

export function existingGraveyards(
  candidates: Graveyard[],
  isDir: (path: string) => boolean = (path) =>
    // A graveyard that cannot be inspected is left alone: nothing in it is removed.
    Result.try({
      try: () => lstatSync(path).isDirectory(),
      catch: fileFailure(path),
    }).unwrapOr(false),
): Graveyard[] {
  return candidates.filter((g) => isDir(g.path));
}

export function graveyardEntries(path: string): string[] {
  // Entries that cannot be listed are not offered for removal.
  return Result.try({ try: () => readdirSync(path), catch: fileFailure(path) })
    .map((names) => names.map((name) => join(path, name)))
    .unwrapOr([]);
}

// rm-improved writes local ctime text; newer writers may use ISO instants.
// Interpret the former in the machine's zone, just as rip does when restoring.
/** A burial timestamp is not a time. */
class RipTimeUnreadable extends TaggedError("RipTimeUnreadable")<{
  message: string;
}> {}
function ripTime(timestamp: string): number | undefined {
  const iso = Result.try({
    try: () => Temporal.Instant.from(timestamp.trim()).epochMilliseconds,
    catch: (cause) => new RipTimeUnreadable({ message: errorMessage(cause) }),
  });
  if (iso.isOk()) return iso.value;
  const fields = timestamp
    .trim()
    .match(
      /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/u,
    );
  if (fields === null) return undefined;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return Result.try({
    try: () =>
      Temporal.PlainDateTime.from(
        {
          year: Number(fields[6]),
          month: months.indexOf(fields[1] ?? "") + 1,
          day: Number(fields[2]),
          hour: Number(fields[3]),
          minute: Number(fields[4]),
          second: Number(fields[5]),
        },
        { overflow: "reject" },
      ).toZonedDateTime(Temporal.Now.timeZoneId()).epochMilliseconds,
    catch: (cause) => new RipTimeUnreadable({ message: errorMessage(cause) }),
  }).unwrapOr(undefined);
}

function readRecord(path: string) {
  const record = join(path, ".record");
  return Result.try({
    try: () => readFileSync(record, "utf8"),
    catch: fileFailure(record),
  });
}

export function ripRecords(path: string): RipRecord[] {
  const contents = readRecord(path);
  // No rows means burial is unknown; ripBurial must then not estimate over an unreadable record.
  if (contents.isErr()) return [];
  return contents.value.split(/\r?\n/u).flatMap((line) => {
    const [timestamp, original, destination] = line.split("\t");
    if (
      timestamp === undefined ||
      original === undefined ||
      destination === undefined
    )
      return [];
    const time = ripTime(timestamp);
    return time === undefined ? [] : [{ time, original, destination }];
  });
}

/** Search only workspace and state roots, breadth first, without traversing links. */
export async function discoverRipGraveyards(
  home = homedir(),
): Promise<string[]> {
  const pending = [
    { path: join(home, "Workspace"), depth: 0, limit: 3 },
    { path: join(home, "dotfiles.ws"), depth: 0, limit: 3 },
    { path: join(home, ".local/state"), depth: 0, limit: 4 },
  ];
  const found: string[] = [];
  const deadline = performance.now() + 2000;
  for (let index = 0; index < pending.length && index < 20_000; index++) {
    if (performance.now() >= deadline) break;
    const item = pending[index];
    if (item === undefined) break;
    const stat = await lstat(item.path).catch(() => null);
    if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) continue;
    const entries = await readdir(item.path, { withFileTypes: true }).catch(
      () => [],
    );
    const record = entries.find(
      (entry) => entry.name === ".record" && entry.isFile(),
    );
    const recordStat =
      record === undefined
        ? null
        : await lstat(join(item.path, ".record")).catch(() => null);
    if (
      recordStat !== null &&
      ripRecords(item.path).some(
        (row) =>
          row.original.length > 0 &&
          resolve(row.destination).startsWith(`${resolve(item.path)}${sep}`),
      )
    ) {
      found.push(resolve(item.path));
      continue;
    }
    if (item.depth >= item.limit) continue;
    pending.push(
      ...entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({
          path: join(item.path, entry.name),
          depth: item.depth + 1,
          limit: item.limit,
        })),
    );
  }
  return found;
}

export const UNKNOWN_RIP_BURIAL =
  "burial time unknown: missing, unreadable, or invalid burial record";

export function ripGraveyardRoot(env = process.env, home = homedir()): string {
  return resolve(
    env["RIP_GRAVEYARD"] ??
      join(env["XDG_DATA_HOME"] ?? join(home, ".local/share"), "graveyard"),
  );
}

export type RipBurial = {
  /** Epoch milliseconds. */
  readonly time: number;
  /** True when no record exists and the time is the entry's own ctime. */
  readonly estimated: boolean;
};

/** Estimate for a top-level graveyard entry with no record anywhere beneath it.
 * A rename into the graveyard sets ctime and later changes only move it later, so the
 * estimate never precedes burial. Symlinks, unreadable entries, `.record`, and entries
 * nested below the top level have no estimate and stay unknown.
 */
export async function ripCtimeEstimate(
  root: string,
  path: string,
): Promise<number | undefined> {
  const entry = resolve(path);
  if (
    dirname(entry) !== resolve(root) ||
    entry === join(resolve(root), ".record")
  )
    return undefined;
  const stat = await Result.tryPromise({
    try: () => lstat(entry),
    catch: fileFailure(entry),
  });
  if (stat.isErr() || stat.value.isSymbolicLink()) return undefined;
  const ctime = Math.floor(stat.value.ctimeMs);
  return Number.isFinite(ctime) ? ctime : undefined;
}

async function estimatedBurial(
  root: string,
  path: string,
): Promise<RipBurial | undefined> {
  // A record that cannot be read may name a later burial below this entry.
  const record = readRecord(root);
  if (record.isErr() && record.error._tag === "FileUnusable") return undefined;
  const estimate = await ripCtimeEstimate(root, path);
  return estimate === undefined
    ? undefined
    : { time: estimate, estimated: true };
}

export async function ripBurialTime(
  root: string,
  path: string,
  records = ripRecords(root),
  check: () => void = () => {},
): Promise<number | undefined> {
  return (await ripBurial(root, path, records, check))?.time;
}

/** A mirrored parent is dated only when every payload below it has a record.
 * Descendants of a recorded payload share its burial, never their source mtime.
 * A top-level entry with no record at all falls back to its own ctime, marked estimated.
 */
export async function ripBurial(
  root: string,
  path: string,
  records = ripRecords(root),
  check: () => void = () => {},
): Promise<RipBurial | undefined> {
  const times = new Map<string, number>();
  const containers = new Set<string>();
  for (const record of records) {
    check();
    const destination = resolve(record.destination);
    if (!destination.startsWith(`${root}${sep}`)) continue;
    times.set(
      destination,
      Math.max(times.get(destination) ?? -Infinity, record.time),
    );
    let parent = dirname(destination);
    while (parent !== root && parent.startsWith(`${root}${sep}`)) {
      containers.add(parent);
      parent = dirname(parent);
    }
  }
  let ancestor = path;
  while (ancestor !== root && ancestor.startsWith(`${root}${sep}`)) {
    const time = times.get(ancestor);
    if (time !== undefined) {
      const newer = records.filter((record) =>
        resolve(record.destination).startsWith(`${path}${sep}`),
      );
      return {
        time: Math.max(time, ...newer.map((record) => record.time)),
        estimated: false,
      };
    }
    ancestor = dirname(ancestor);
  }
  const descendantTimes = records
    .filter((record) => resolve(record.destination).startsWith(`${path}${sep}`))
    .map((record) => record.time);
  let newest: number | undefined =
    descendantTimes.length === 0 ? undefined : Math.max(...descendantTimes);
  const pending = [path];
  while (pending.length > 0) {
    check();
    const entry = pending.pop();
    if (entry === undefined) break;
    const time = times.get(entry);
    if (time !== undefined) {
      newest = Math.max(newest ?? -Infinity, time);
      continue;
    }
    // Only the requested entry itself can be estimated: no record lies beneath it.
    if (entry !== root && !containers.has(entry))
      return entry === path ? estimatedBurial(root, path) : undefined;
    const stat = await lstat(entry);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    pending.push(
      ...(await readdir(entry))
        .filter((name) => entry !== root || name !== ".record")
        .map((name) => join(entry, name)),
    );
  }
  return newest === undefined ? undefined : { time: newest, estimated: false };
}
