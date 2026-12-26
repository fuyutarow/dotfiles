import { ending } from "@dotfiles/shared/src/program.ts";
import { peek } from "@dotfiles/shared/src/peek.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cli } from "cleye";
import { consola } from "consola";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  statfs as statfsAsync,
  writeFile,
} from "node:fs/promises";
import {
  type FileAbsent,
  fileFailure,
  type FileUnusable,
} from "@dotfiles/shared/src/files.ts";
import { open, unlink, stat as fileStat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import {
  loadStorageHeadroom,
  storageLine,
} from "@dotfiles/shared/src/storage-headroom.ts";

// Consumer: a user-systemd timer and the Claude storage hook. One short run checks the Windows
// drive and host RAM under WSL, reclaims only the repository's unattended-safe tiers, and stops
// compute work at an emergency floor. The hook starts the unit asynchronously; it never does GC.
// Research outputs are outside this controller.

const GiB = 1024 ** 3;
const REGULAR_RECLAIM_COOLDOWN_MS = 60 * 60 * 1000;
/** Expiry walks the whole graveyard, which took 75 s of CPU, and holds the lock that the cleaning of /tmp needs. */
const EXPIRY_COOLDOWN_MS = 60 * 60 * 1000;
const EMERGENCY_RECLAIM_COOLDOWN_MS = 5 * 60 * 1000;
const POLICY_PATH = join(REPO_ROOT, "agents/hooks/storage-headroom.toml");
const STAMP_PATH = join(
  homedir(),
  ".local/state/wsl-capacity-recover/last-attempt",
);
const EXPIRY_STAMP_PATH = join(
  homedir(),
  ".local/state/wsl-capacity-recover/last-expiry",
);
const VERDICT_PATH = join(
  homedir(),
  ".local/state/wsl-capacity-recover/latest-verdict.json",
);
const CACHE_DROP_STAMP_PATH = join(
  homedir(),
  ".local/state/wsl-capacity-recover/last-cache-drop",
);
const COMPUTE_NAMES = new Set([
  "julia",
  "cargo",
  "rustc",
  "clippy-driver",
  "polysearch",
]);
const DEDICATED_UNIT =
  /^(?:sb-|agent-resource-|fd-|polysearch-)[A-Za-z0-9_.@-]+\.(?:service|scope)$/u;
const POWERSHELL =
  "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const WSL_DISTRO = "Ubuntu-24.04";
const MEMORY_AVAILABLE_EMERGENCY_MB = 2048;
// Early drop band: the 2026-11-14 run kept hitting HOLD+memory_emergency at ~900-1100 MB. The 19:06
// drop came only after availability fell below 2048 MB, and the 10-minute cooldown then let it
// fall again to ~1000 MB before the next drop. Dropping from 4096 MB leaves headroom for that gap.
export const MEMORY_EARLY_DROP_MB = 4096;
const CACHE_DROP_COOLDOWN_MS = 10 * 60 * 1000;
// Persisted across timer invocations; one extra cache drop per continuous emergency.
export const EMERGENCY_CACHE_DROP_OVERRIDE_LIMIT = 1;
const EMERGENCY_EPISODE_PATH = join(
  homedir(),
  ".local/state/wsl-capacity-recover/emergency-cache-drop",
);
const DROP_CACHE_UNIT = "dotfiles-dropcache.service";
const HARD_PAGE_READS_EMERGENCY_PER_SECOND = 500;
export const TMPFS_RECLAIM_PERCENT = 80;
type Policy = {
  path: string;
  denyBytes: number;
  stopBytes: number;
};

export type HostMemory = {
  availableMb: number;
  pageReadsPerSecond: number;
};

export type RecoveryVerdictRecord = {
  schema: 1;
  verdict: "OK" | "HOLD";
  memory_emergency: boolean;
  windows_available_mb: number | null;
  recorded_at: string;
};

export function recoveryVerdictRecord(
  verdict: "OK" | "HOLD",
  isMemoryEmergency: boolean,
  memory: HostMemory | null,
  recordedAt: string,
): RecoveryVerdictRecord {
  return {
    schema: 1,
    verdict,
    memory_emergency: isMemoryEmergency,
    windows_available_mb: memory?.availableMb ?? null,
    recorded_at: recordedAt,
  };
}

export async function writeRecoveryVerdict(
  record: RecoveryVerdictRecord,
  path = VERDICT_PATH,
): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(record)}\n`);
  await rename(temporary, path);
}

export type ComputeProcess = {
  pid: number;
  uid: number;
  comm: string;
  startTicks: string;
  cgroup: string;
};

export type StopTarget =
  | { kind: "unit"; name: string }
  | { kind: "pid"; pid: number; startTicks: string; comm: string };

/** The storage policy cannot be read or does not give a usable host C: threshold. */
export class PolicyRefused extends TaggedError("PolicyRefused")<{
  message: string;
}> {}

/** The free bytes of the watched drive cannot be read, or the count is not usable. */
export class FreeSpaceUnreadable extends TaggedError("FreeSpaceUnreadable")<{
  message: string;
}> {}

/** The /tmp tmpfs capacity cannot be read, or its counts are not usable. */
export class TmpfsCapacityUnreadable extends TaggedError(
  "TmpfsCapacityUnreadable",
)<{ message: string }> {}

/** TMPFS_RECLAIM_PERCENT is not an integer from 1 to 84. */
export class TmpfsThresholdRefused extends TaggedError(
  "TmpfsThresholdRefused",
)<{ message: string }> {}

/** The command could not be started, or what it printed could not be collected. */
export class CommandUnrunnable extends TaggedError("CommandUnrunnable")<{
  message: string;
}> {}

const unrunnable = (cause: unknown): CommandUnrunnable =>
  new CommandUnrunnable({ message: String(cause) });

/** The kernel did not deliver the signal. */
export class SignalRefused extends TaggedError("SignalRefused")<{
  message: string;
}> {}

const signalRefused = (cause: unknown): SignalRefused =>
  new SignalRefused({ message: String(cause) });

export function loadRecoveryPolicy(
  path = POLICY_PATH,
): Result<Policy, PolicyRefused> {
  const loaded = loadStorageHeadroom(path);
  if (loaded.errors.length > 0)
    return Result.err(new PolicyRefused({ message: loaded.errors.join("; ") }));
  const host = loaded.drives.find((drive) => drive.label.startsWith("host C:"));
  if (
    host === undefined ||
    host.stop_gib === undefined ||
    host.stop_gib <= 0 ||
    host.deny_gib <= host.stop_gib
  ) {
    return Result.err(
      new PolicyRefused({
        message: `drive.host needs path and 0 < stop_gib < deny_gib in ${path}`,
      }),
    );
  }
  return Result.ok({
    path: host.path,
    denyBytes: storageLine(host.deny_gib, host.deny_pct, null),
    stopBytes: host.stop_gib * GiB,
  });
}

async function freeBytes(
  path: string,
): Promise<Result<number, FreeSpaceUnreadable>> {
  const stats = await Result.tryPromise({
    try: () => statfsAsync(path),
    catch: (e: unknown) => new FreeSpaceUnreadable({ message: String(e) }),
  });
  if (stats.isErr()) return Result.err(stats.error);
  const value = stats.value.bavail * stats.value.bsize;
  if (!Number.isSafeInteger(value) || value < 0) {
    return Result.err(
      new FreeSpaceUnreadable({
        message: `${path} returned an invalid free-byte count`,
      }),
    );
  }
  return Result.ok(value);
}

function gib(bytes: number): string {
  return `${(bytes / GiB).toFixed(1)}GiB`;
}

export function shouldReclaim(
  free: number,
  policy: Pick<Policy, "denyBytes" | "stopBytes">,
  lastAttemptMs: number,
  nowMs: number,
): boolean {
  if (free >= policy.denyBytes) return false;
  const cooldown =
    free < policy.stopBytes
      ? EMERGENCY_RECLAIM_COOLDOWN_MS
      : REGULAR_RECLAIM_COOLDOWN_MS;
  return nowMs - lastAttemptMs >= cooldown;
}

export type TmpfsUsage = {
  inodes: { used: number; total: number; percent: number };
  bytes: { used: number; total: number; percent: number };
};

export function tmpfsUsage(
  stats: Pick<
    Awaited<ReturnType<typeof statfsAsync>>,
    "files" | "ffree" | "blocks" | "bavail" | "bsize"
  >,
): Result<TmpfsUsage, TmpfsCapacityUnreadable> {
  const total = Number(stats.files);
  const free = Number(stats.ffree);
  const used = total - free;
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  const availableBytes = Number(stats.bavail) * Number(stats.bsize);
  const usedBytes = totalBytes - availableBytes;
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(free) ||
    total <= 0 ||
    free < 0 ||
    used < 0 ||
    used > total ||
    !Number.isSafeInteger(totalBytes) ||
    !Number.isSafeInteger(availableBytes) ||
    totalBytes <= 0 ||
    availableBytes < 0 ||
    usedBytes < 0 ||
    usedBytes > totalBytes
  ) {
    return Result.err(
      new TmpfsCapacityUnreadable({
        message: "/tmp returned invalid tmpfs capacity counts",
      }),
    );
  }
  return Result.ok({
    inodes: { used, total, percent: (used / total) * 100 },
    bytes: {
      used: usedBytes,
      total: totalBytes,
      percent: (usedBytes / totalBytes) * 100,
    },
  });
}

export function tmpfsThreshold(
  raw: string | undefined,
): Result<number, TmpfsThresholdRefused> {
  const percent = Number(raw);
  if (
    raw === undefined ||
    !Number.isInteger(percent) ||
    percent <= 0 ||
    percent >= 85
  ) {
    return Result.err(
      new TmpfsThresholdRefused({
        message: `TMPFS_RECLAIM_PERCENT must be an integer from 1 to 84`,
      }),
    );
  }
  return Result.ok(percent);
}

const unmeasured = (cause: unknown): TmpfsCapacityUnreadable =>
  new TmpfsCapacityUnreadable({ message: String(cause) });

export async function recoverTmpfsCapacity(options: {
  thresholdPercent: number;
  measure: () =>
    | Result<TmpfsUsage, TmpfsCapacityUnreadable>
    | Promise<Result<TmpfsUsage, TmpfsCapacityUnreadable>>;
  runTarget: () => Promise<{ code: number; timedOut: boolean; output: string }>;
  log: (message: string) => void;
  warn: (message: string) => void;
}): Promise<void> {
  const measuredBefore = await Result.tryPromise({
    try: async () => options.measure(),
    catch: unmeasured,
  });
  if (measuredBefore.isErr()) {
    options.warn(
      `WARN tmpfs capacity measurement failed: ${measuredBefore.error.message}\n`,
    );
    return;
  }
  if (measuredBefore.value.isErr()) {
    options.warn(
      `WARN tmpfs capacity measurement failed: ${measuredBefore.value.error.message}\n`,
    );
    return;
  }
  const before = measuredBefore.value.value;
  const pressure = Math.max(before.inodes.percent, before.bytes.percent);
  if (pressure < options.thresholdPercent) {
    options.log(
      `TMPFS HOLD inodes=${before.inodes.used}/${before.inodes.total} (${before.inodes.percent.toFixed(1)}%) bytes=${gib(before.bytes.used)}/${gib(before.bytes.total)} (${before.bytes.percent.toFixed(1)}%) threshold=${options.thresholdPercent}%\n`,
    );
    return;
  }
  const action = await Result.tryPromise({
    try: options.runTarget,
    catch: unrunnable,
  });
  if (action.isErr()) {
    options.warn(`WARN tmpfs reclaim failed: ${action.error.message}\n`);
    return;
  }
  const measuredAfter = await Result.tryPromise({
    try: async () => options.measure(),
    catch: unmeasured,
  });
  if (measuredAfter.isErr()) {
    options.warn(
      `WARN tmpfs post-reclaim measurement failed: ${measuredAfter.error.message}\n`,
    );
    return;
  }
  if (measuredAfter.value.isErr()) {
    options.warn(
      `WARN tmpfs post-reclaim measurement failed: ${measuredAfter.value.error.message}\n`,
    );
    return;
  }
  const result = action.value;
  const after = measuredAfter.value.value;
  const reclaimed = before.inodes.used - after.inodes.used;
  const reclaimedBytes = before.bytes.used - after.bytes.used;
  const line =
    `TMPFS_RECLAIM exit=${result.code} timeout=${result.timedOut} ` +
    `before_inodes=${before.inodes.used}/${before.inodes.total} after_inodes=${after.inodes.used}/${after.inodes.total} ` +
    `before_bytes=${gib(before.bytes.used)}/${gib(before.bytes.total)} after_bytes=${gib(after.bytes.used)}/${gib(after.bytes.total)} ` +
    `reclaimed_inodes=${reclaimed} reclaimed_bytes=${gib(reclaimedBytes)} detail=${JSON.stringify(result.output)}\n`;
  if (result.code !== 0 || result.timedOut) options.warn(line);
  else options.log(line);
}

async function measureTmpfs(): Promise<
  Result<TmpfsUsage, TmpfsCapacityUnreadable>
> {
  return tmpfsUsage(await statfsAsync("/tmp", { bigint: true }));
}

const DISK_RECLAIM = join(REPO_ROOT, "tools/disk-reclaim/src/reclaim.ts");

function miseBinary(): string {
  return Bun.which("mise") ?? "/home/linuxbrew/.linuxbrew/bin/mise";
}

// The controller reaches the disk-reclaim CLI directly with an explicit target; no mise task
// stands between them, so a renamed task cannot silently turn a stage into a failed spawn.
export function diskReclaimArgv(mise: string, target: string): string[] {
  return [
    mise,
    "exec",
    "--",
    "bun",
    DISK_RECLAIM,
    "run",
    target,
    "--yes",
    "--no-progress",
    "--json",
  ];
}

/** Runs the expiry and writes its line; false when it failed. */
async function expireAndTell(dryRun: boolean): Promise<boolean> {
  const expiry = await Result.tryPromise({
    try: () =>
      expireGraveyard(dryRun, (stage) =>
        runBounded(
          stage.argv,
          stage.timeoutMs,
          undefined,
          undefined,
          dryRun ? Number.POSITIVE_INFINITY : 1200,
        ),
      ),
    catch: unrunnable,
  });
  if (expiry.isErr()) {
    process.stderr.write(`GRAVEYARD failed: ${expiry.error.message}\n`);
    return false;
  }
  const { code, timedOut, output } = expiry.value;
  process.stdout.write(
    `GRAVEYARD ${dryRun ? "PLAN" : "EXPIRE"} exit=${code} timeout=${timedOut} detail=${JSON.stringify(output)}\n`,
  );
  return code === 0 && !timedOut;
}

export type ReclaimStage = {
  name: string;
  argv: string[];
  timeoutMs: number;
};

/** Timer maintenance is independent of host pressure and the recovery cooldown. */
export async function expireGraveyard(
  dryRun: boolean,
  run: (stage: ReclaimStage) => Promise<StageRun>,
  mise = miseBinary(),
): Promise<StageRun> {
  const argv = diskReclaimArgv(mise, "rip-expire");
  if (dryRun) {
    argv[argv.indexOf("run")] = "plan";
    argv.splice(argv.indexOf("--yes"), 1);
  }
  // Expiry spends at most two minutes on incremental work; allow time to flush
  // its partial receipt before the controller's outer deadline.
  return run({ name: "rip-expire", argv, timeoutMs: 3 * 60_000 });
}

export function reclaimStages(mise: string): ReclaimStage[] {
  return [{ name: "clean", timeoutMs: 120_000 }].map(({ name, timeoutMs }) => ({
    name,
    argv: diskReclaimArgv(mise, name),
    timeoutMs,
  }));
}

// Every command the controller spawns that names a mise task, a disk-reclaim target, or a mise
// subcommand. The test resolves each one against this checkout.
export function controllerCalls(mise = "mise"): ReclaimStage[] {
  return [
    {
      name: "tmpfs",
      argv: diskReclaimArgv(mise, "tmpfs"),
      timeoutMs: 120_000,
    },
    {
      name: "rip-expire",
      argv: diskReclaimArgv(mise, "rip-expire"),
      timeoutMs: 120_000,
    },
    ...reclaimStages(mise),
    {
      name: "cargo-clean",
      argv: [mise, "exec", "--", "cargo", "clean"],
      timeoutMs: 300_000,
    },
  ];
}

async function runTmpfsTarget(): Promise<{
  code: number;
  timedOut: boolean;
  output: string;
}> {
  return runBounded(diskReclaimArgv(miseBinary(), "tmpfs"), 120_000);
}

/**
 * When the stamp says the last run was: 0 with no stamp, now with one that cannot be looked at, so a
 * cooldown that cannot be read does not let a cleaner run.
 */
export async function readLastAttemptMs(path = STAMP_PATH): Promise<number> {
  return (
    await Result.tryPromise({
      try: () => stat(path),
      catch: fileFailure(path),
    })
  ).match({
    ok: (value) => value.mtimeMs,
    err: stampUnread,
  });
}

function stampUnread(error: FileAbsent | FileUnusable): number {
  if (error._tag === "FileAbsent") return 0;
  consola.warn(`WARN stamp unreadable, cooling down: ${error.message}`);
  return Temporal.Now.instant().epochMilliseconds;
}

/** Whether an hour has passed since the graveyard was last walked. */
export function expiryIsDue(lastMs: number, nowMs: number): boolean {
  return nowMs - lastMs >= EXPIRY_COOLDOWN_MS;
}

async function markAttempt(path = STAMP_PATH): Promise<void> {
  const result = await Result.tryPromise({
    try: async () => {
      await mkdir(join(homedir(), ".local/state/wsl-capacity-recover"), {
        recursive: true,
      });
      await writeFile(
        path,
        `${Temporal.Now.instant().toString({ fractionalSecondDigits: 3 })}\n`,
      );
    },
    catch: fileFailure(path),
  });
  // The reclaim still runs: its tiers are safe unattended, and a lost stamp only brings the next run sooner.
  if (result.isErr()) {
    consola.warn(`WARN stamp unavailable: ${result.error.message}`);
  }
}

export function shouldDropPageCache(
  lastAttemptMs: number,
  nowMs: number,
): boolean {
  return nowMs - lastAttemptMs >= CACHE_DROP_COOLDOWN_MS;
}

export async function readLastCacheDropMs(
  path = CACHE_DROP_STAMP_PATH,
): Promise<number> {
  return (
    await Result.tryPromise({
      try: async () => Number((await readFile(path, "utf8")).trim()),
      catch: fileFailure(path),
    })
  ).match({
    ok: (value) => (Number.isFinite(value) ? value : 0),
    err: stampUnread,
  });
}

async function markCacheDropAttempt(): Promise<boolean> {
  const result = await Result.tryPromise({
    try: async () => {
      await mkdir(join(homedir(), ".local/state/wsl-capacity-recover"), {
        recursive: true,
      });
      await writeFile(
        CACHE_DROP_STAMP_PATH,
        `${Temporal.Now.instant().epochMilliseconds}\n`,
      );
    },
    catch: fileFailure(CACHE_DROP_STAMP_PATH),
  });
  if (result.isErr()) {
    consola.warn(
      `WARN cache-drop rate-limit stamp unavailable: ${result.error.message}`,
    );
    return false;
  }
  return true;
}

async function cacheDropAllowed(): Promise<boolean> {
  return shouldDropPageCache(
    await readLastCacheDropMs(),
    Temporal.Now.instant().epochMilliseconds,
  );
}

async function runBounded(
  argv: string[],
  timeoutMs: number,
  cwd = REPO_ROOT,
  env?: NodeJS.ProcessEnv,
  outputLimit = 1200,
): Promise<{
  code: number;
  timedOut: boolean;
  output: string;
}> {
  const { code, stdout, stderr, timedOut } = await ending(argv, {
    cwd,
    timeoutMs,
    ...(env === undefined ? {} : { env }),
  });
  return {
    code,
    timedOut,
    output: `${stdout}\n${stderr}`.trim().slice(-outputLimit),
  };
}

function encodedPowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

const MEMORY_PROBE = `
$ErrorActionPreference = 'Stop'
$available = @(); $reads = @()
1..3 | ForEach-Object {
  $m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
  $available += $m.AvailableMBytes
  $reads += $m.PageReadsPersec
  if ($_ -lt 3) { Start-Sleep -Milliseconds 400 }
}
"available_mb=" + [int](($available | Measure-Object -Average).Average)
"page_reads_s=" + [int](($reads | Measure-Object -Average).Average)
`;

export function parseHostMemory(output: string): HostMemory | null {
  const availableMb = Number(/(?:^|\n)available_mb=(\d+)/u.exec(output)?.[1]);
  const pageReadsPerSecond = Number(
    /(?:^|\n)page_reads_s=(\d+)/u.exec(output)?.[1],
  );
  if (
    !Number.isSafeInteger(availableMb) ||
    !Number.isSafeInteger(pageReadsPerSecond) ||
    !output.includes("available_mb=") ||
    !output.includes("page_reads_s=")
  ) {
    return null;
  }
  return { availableMb, pageReadsPerSecond };
}

export function memoryEmergency(memory: HostMemory | null): boolean {
  return (
    memory !== null &&
    memory.availableMb < MEMORY_AVAILABLE_EMERGENCY_MB &&
    memory.pageReadsPerSecond > HARD_PAGE_READS_EMERGENCY_PER_SECOND
  );
}

export type MemoryDropPlan = "emergency" | "low" | "early" | "none";

/** One classification for the memory lever; "emergency" is exactly memoryEmergency(). */
export function memoryDropPlan(memory: HostMemory | null): MemoryDropPlan {
  if (memory === null) return "none";
  if (memoryEmergency(memory)) return "emergency";
  if (memory.availableMb < MEMORY_AVAILABLE_EMERGENCY_MB) return "low";
  if (memory.availableMb < MEMORY_EARLY_DROP_MB) return "early";
  return "none";
}

type MemoryEmergencyOptions = {
  before: HostMemory;
  beforeBuffCacheMb?: number | null;
  /** Set only by the early band; absent keeps the emergency and low-memory log lines unchanged. */
  reason?: "early";
  thresholdMb: number;
  isLeverAvailable: () => boolean | Promise<boolean>;
  startLever: () => boolean | Promise<boolean>;
  fallbackDrop: () => boolean | Promise<boolean>;
  wait: () => void | Promise<void>;
  measure: () => HostMemory | null | Promise<HostMemory | null>;
  measureBuffCache?: () => number | null | Promise<number | null>;
  canAttemptDrop?: () => boolean | Promise<boolean>;
  claimEmergencyOverride?: () => boolean | Promise<boolean>;
  markDropAttempt?: () => boolean | void | Promise<boolean>;
  fallbackWhenUnavailable?: boolean;
  isRestored?: (memory: HostMemory | null) => boolean;
  stopOnFailure?: boolean;
  stopCompute: (recovery: MemoryRecovery) => void | Promise<void>;
};

export type MemoryRecovery = {
  leverAttempted: boolean;
  dropAttempted: boolean;
  beforeMb: number;
  afterMb: number | null;
  memoryAfter: HostMemory | null;
  beforeBuffCacheMb: number | null;
  afterBuffCacheMb: number | null;
  outcome: string;
  emergencyOverride: boolean;
  stopped: boolean;
};

/** Atomic claim survives timer restarts; a clear measurement ends the episode. */
export async function claimEmergencyCacheDrop(
  path = EMERGENCY_EPISODE_PATH,
): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  const claimed = await Result.tryPromise({
    try: () => open(path, "wx"),
    catch: fileFailure(path),
  });
  // No claim, no extra drop, whatever the reason; only "already claimed" goes without a word.
  if (claimed.isErr()) {
    const { error } = claimed;
    if (error._tag !== "FileUnusable" || error.code !== "EEXIST")
      consola.warn(`WARN emergency episode claim failed: ${error.message}`);
    return false;
  }
  await using file = claimed.value;
  await file.sync();
  await using directory = await open(dirname(path), "r");
  await directory.sync();
  return true;
}

export async function resetEmergencyCacheDrop(
  path = EMERGENCY_EPISODE_PATH,
): Promise<void> {
  const removed = await Result.tryPromise({
    try: () => unlink(path),
    catch: fileFailure(path),
  });
  if (removed.isErr() && removed.error._tag === "FileUnusable") {
    consola.warn(
      `WARN emergency episode reset failed: ${removed.error.message}`,
    );
  }
}

async function performCacheDrop(
  options: MemoryEmergencyOptions,
  available: boolean,
): Promise<{
  leverAttempted: boolean;
  dropAttempted: boolean;
  outcome: string;
}> {
  if (!available && options.fallbackWhenUnavailable === false) {
    return {
      leverAttempted: false,
      dropAttempted: false,
      outcome: "unavailable",
    };
  }
  if ((await options.markDropAttempt?.()) === false) {
    return {
      leverAttempted: false,
      dropAttempted: false,
      outcome: "rate-limit-state-unavailable",
    };
  }
  if (available) {
    const started = await options.startLever();
    if (started) {
      return { leverAttempted: true, dropAttempted: true, outcome: "started" };
    }
    consola.warn(
      `${DROP_CACHE_UNIT} start failed; using existing WSL-root cache drop fallback`,
    );
    const dropped = await options.fallbackDrop();
    return {
      leverAttempted: true,
      dropAttempted: true,
      outcome: dropped
        ? "start-failed-fallback"
        : "start-failed-fallback-failed",
    };
  }
  consola.info(
    `${DROP_CACHE_UNIT} unavailable; using existing WSL-root cache drop fallback`,
  );
  const dropped = await options.fallbackDrop();
  return {
    leverAttempted: false,
    dropAttempted: true,
    outcome: dropped ? "unavailable-fallback" : "unavailable-fallback-failed",
  };
}

export async function recoverMemoryEmergency(
  options: MemoryEmergencyOptions,
): Promise<MemoryRecovery> {
  const available = await options.isLeverAvailable();
  let leverAttempted = false;
  let dropAttempted = false;
  let outcome: string = "rate-limited";
  const canAttempt = (await options.canAttemptDrop?.()) ?? true;
  const emergencyOverride =
    !canAttempt &&
    options.stopOnFailure !== false &&
    memoryEmergency(options.before) &&
    (await (options.claimEmergencyOverride ?? claimEmergencyCacheDrop)());
  if (canAttempt || emergencyOverride) {
    const result = await performCacheDrop(options, available);
    leverAttempted = result.leverAttempted;
    dropAttempted = result.dropAttempted;
    outcome = result.outcome;
  }
  if (dropAttempted) await options.wait();
  const after = await options.measure();
  const afterBuffCacheMb = (await options.measureBuffCache?.()) ?? null;
  const restored =
    options.isRestored !== undefined
      ? options.isRestored(after)
      : after !== null &&
        !(
          after.availableMb < options.thresholdMb &&
          after.pageReadsPerSecond > HARD_PAGE_READS_EMERGENCY_PER_SECOND
        );
  if (restored && dropAttempted) outcome = "restored";
  else if (outcome === "started") outcome = "no-effect";
  consola.info(
    `MEM_RECLAIM ${options.reason === undefined ? "" : `reason=${options.reason} `}` +
      `lever=${leverAttempted ? DROP_CACHE_UNIT : "unavailable"} ` +
      `attempted=${dropAttempted} ` +
      `emergency_override=${emergencyOverride} override_limit=${EMERGENCY_CACHE_DROP_OVERRIDE_LIMIT} ` +
      `before_mb=${options.before.availableMb} after_mb=${after?.availableMb ?? "unknown"} ` +
      `delta_mb=${after === null ? "unknown" : after.availableMb - options.before.availableMb} ` +
      `before_buff_cache_mb=${options.beforeBuffCacheMb ?? "unknown"} ` +
      `after_buff_cache_mb=${afterBuffCacheMb ?? "unknown"} ` +
      `buff_cache_delta_mb=${afterBuffCacheMb === null || options.beforeBuffCacheMb === null || options.beforeBuffCacheMb === undefined ? "unknown" : afterBuffCacheMb - options.beforeBuffCacheMb} ` +
      `outcome=${outcome}\n`,
  );
  // Tool faults, unknown measurements, and exhausted override budgets never authorize STOP.
  const dropSucceeded =
    dropAttempted &&
    [
      "restored",
      "no-effect",
      "unavailable-fallback",
      "start-failed-fallback",
    ].includes(outcome);
  const stopped =
    !restored &&
    after !== null &&
    dropSucceeded &&
    options.stopOnFailure !== false;
  const recovery = {
    leverAttempted,
    dropAttempted,
    beforeMb: options.before.availableMb,
    afterMb: after?.availableMb ?? null,
    memoryAfter: after,
    beforeBuffCacheMb: options.beforeBuffCacheMb ?? null,
    afterBuffCacheMb,
    outcome,
    emergencyOverride,
    stopped,
  };
  if (stopped) await options.stopCompute(recovery);
  return recovery;
}

async function guestBuffCacheMb(): Promise<number | null> {
  const result = await Result.tryPromise({
    try: () => readFile("/proc/meminfo", "utf8"),
    catch: fileFailure("/proc/meminfo"),
  });
  // Only a figure in a log line: "unknown" is right for either failure.
  if (result.isErr()) return null;
  const values = new Map(
    [
      ...result.value.matchAll(
        /^(Buffers|Cached|SReclaimable|Shmem):\s+(\d+) kB$/gmu,
      ),
    ].map((match) => [match[1], Number(match[2])]),
  );
  const names = ["Buffers", "Cached", "SReclaimable", "Shmem"];
  if (names.some((name) => !values.has(name))) return null;
  const total =
    (values.get("Buffers") ?? 0) +
    (values.get("Cached") ?? 0) +
    (values.get("SReclaimable") ?? 0) -
    (values.get("Shmem") ?? 0);
  return Math.max(0, Math.round(total / 1024));
}

// Either probe failing leaves the fallback drop, which pulls the same lever by another road.
async function dropCacheLeverAvailable(): Promise<boolean> {
  const result = await Result.tryPromise({
    try: () => runBounded(["systemctl", "cat", DROP_CACHE_UNIT], 5_000),
    catch: unrunnable,
  });
  return result.isOk() && result.value.code === 0 && !result.value.timedOut;
}

async function startDropCacheLever(): Promise<boolean> {
  const result = await Result.tryPromise({
    try: () =>
      runBounded(["sudo", "-n", "systemctl", "start", DROP_CACHE_UNIT], 30_000),
    catch: unrunnable,
  });
  return result.isOk() && result.value.code === 0 && !result.value.timedOut;
}

export async function probeHostMemory({
  env = process.env,
  powershell = POWERSHELL,
  interopDirectory = "/run/WSL",
  timeoutMs = 10_000,
}: {
  env?: NodeJS.ProcessEnv;
  powershell?: string;
  interopDirectory?: string;
  timeoutMs?: number;
} = {}): Promise<HostMemory | null> {
  const measure = async (probeEnv: NodeJS.ProcessEnv) => {
    const result = await Result.tryPromise({
      try: () =>
        runBounded(
          [
            powershell,
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            encodedPowerShell(MEMORY_PROBE),
          ],
          timeoutMs,
          undefined,
          probeEnv,
        ),
      // Unmeasured memory is "unknown", which never authorizes a stop.
      catch: unrunnable,
    });
    if (result.isErr() || result.value.code !== 0 || result.value.timedOut) {
      return null;
    }
    return parseHostMemory(result.value.output.replaceAll("\r", ""));
  };
  const direct = await measure(env);
  if (direct !== null || env["WSL_INTEROP"] !== undefined) return direct;

  // The user manager inherits no WSL_INTEROP: even an absolute Windows executable then
  // fails with "Invalid argument". Like wsl-audit's local PowerShell transport, borrow a
  // live session socket. Socket files can outlive their sessions, so try up to four,
  // newest first. Keep the caller's environment and never override an explicit socket.
  const names = (
    await Result.tryPromise({
      try: () => readdir(interopDirectory),
      catch: fileFailure(interopDirectory),
    })
  ).match({
    ok: (found) => found,
    err: (error) => {
      if (error._tag === "FileUnusable")
        consola.warn(`WARN no interop socket to borrow: ${error.message}`);
      return [];
    },
  });
  const sockets = await Promise.all(
    names
      .filter((name) => /^\d+_interop$/u.test(name))
      .map(async (name) => {
        const path = join(interopDirectory, name);
        // Only the order in which the sockets are tried; one that cannot be looked at is tried last.
        const info = await peek(fileStat(path), null);
        return { path, mtime: info?.mtimeMs ?? 0 };
      }),
  );
  for (const socket of sockets
    .toSorted((a, b) => b.mtime - a.mtime)
    .slice(0, 4)) {
    const memory = await measure({ ...env, WSL_INTEROP: socket.path });
    if (memory !== null) return memory;
  }
  return null;
}

async function dropPageCache(): Promise<boolean> {
  // Windows can invoke this distro as root without a standing passwordless sudo rule. `sync`
  // makes the following Linux page-cache drop safe for dirty data; only cache is discarded.
  const script = `
$ErrorActionPreference = 'Stop'
& wsl.exe -d ${WSL_DISTRO} -u root --exec /bin/sh -c 'sync; echo 1 > /proc/sys/vm/drop_caches'
exit $LASTEXITCODE
`;
  const result = await Result.tryPromise({
    try: () =>
      runBounded(
        [
          POWERSHELL,
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          encodedPowerShell(script),
        ],
        30_000,
      ),
    catch: unrunnable,
  });
  if (result.isErr()) {
    consola.warn(`WARN page-cache drop failed: ${result.error.message}`);
    return false;
  }
  process.stdout.write(
    `MEM_RECLAIM exit=${result.value.code} timeout=${result.value.timedOut} ` +
      `detail=${JSON.stringify(result.value.output)}\n`,
  );
  return result.value.code === 0 && !result.value.timedOut;
}

export type StageRun = { code: number; timedOut: boolean; output: string };

// A stage that cannot start, times out, or exits non-zero is a failure the caller must surface:
// the unit runs every minute and systemd records only the exit status.
export async function runReclaimStages(options: {
  stages: ReclaimStage[];
  free: number;
  denyBytes: number;
  run: (stage: ReclaimStage) => Promise<StageRun>;
  measure: () =>
    | Result<number, FreeSpaceUnreadable>
    | Promise<Result<number, FreeSpaceUnreadable>>;
  log: (message: string) => void;
  warn: (message: string) => void;
}): Promise<Result<{ free: number; failures: string[] }, FreeSpaceUnreadable>> {
  let free = options.free;
  const failures: string[] = [];
  for (const stage of options.stages) {
    if (free >= options.denyBytes) break;
    const before = free;
    const result = await Result.tryPromise({
      try: () => options.run(stage),
      catch: unrunnable,
    });
    const measured = await options.measure();
    if (measured.isErr()) return Result.err(measured.error);
    free = measured.value;
    if (result.isErr()) {
      failures.push(`${stage.name}: ${result.error.message}`);
      options.warn(
        `WARN reclaim stage=${stage.name} failed: ${result.error.message}\n`,
      );
      continue;
    }
    const line =
      `RECLAIM stage=${stage.name} exit=${result.value.code} timeout=${result.value.timedOut} ` +
      `host_delta=${gib(free - before)} detail=${JSON.stringify(result.value.output)}\n`;
    if (result.value.code !== 0 || result.value.timedOut) {
      failures.push(
        `${stage.name}: exit=${result.value.code} timeout=${result.value.timedOut}`,
      );
      options.warn(line);
    } else {
      options.log(line);
    }
  }
  return Result.ok({ free, failures });
}

async function reclaim(
  policy: Policy,
): Promise<Result<{ free: number; failures: string[] }, FreeSpaceUnreadable>> {
  const initial = await freeBytes(policy.path);
  if (initial.isErr()) return Result.err(initial.error);
  await markAttempt();
  return runReclaimStages({
    stages: reclaimStages(miseBinary()),
    free: initial.value,
    denyBytes: policy.denyBytes,
    // This unattended service may run while compute is active; disk-reclaim judges liveness.
    run: (stage) => runBounded(stage.argv, stage.timeoutMs),
    measure: () => freeBytes(policy.path),
    log: (message) => {
      consola.info(message.trimEnd());
    },
    warn: (message) => {
      consola.warn(message.trimEnd());
    },
  });
}

export function startTicks(statText: string): string | null {
  const close = statText.lastIndexOf(")");
  if (close < 0) return null;
  // After ") ", the state field is #3; starttime is field #22, zero-based index 19.
  return (
    statText
      .slice(close + 2)
      .trim()
      .split(/\s+/u)[19] ?? null
  );
}

export function selectStopTargets(
  processes: ComputeProcess[],
  currentUid: number,
): StopTarget[] {
  const targets = new Map<string, StopTarget>();
  for (const p of processes) {
    if (p.uid !== currentUid || !COMPUTE_NAMES.has(p.comm)) continue;
    const unit = /\/app\.slice\/([^/]+\.(?:service|scope))(?:\/|$)/u.exec(
      p.cgroup,
    )?.[1];
    if (unit !== undefined && DEDICATED_UNIT.test(unit)) {
      targets.set(`unit:${unit}`, { kind: "unit", name: unit });
    } else {
      targets.set(`pid:${p.pid}`, {
        kind: "pid",
        pid: p.pid,
        startTicks: p.startTicks,
        comm: p.comm,
      });
    }
  }
  return [...targets.values()];
}

/** `null` for a process that is not a compute one, or exited between the listing and the read. */
async function readProcess(
  root: string,
  pid: number,
): Promise<Result<ComputeProcess | null, FileUnusable>> {
  const directory = `${root}/${pid}`;
  const result = await Result.tryPromise({
    try: async () => {
      const comm = (await readFile(`${directory}/comm`, "utf8")).trim();
      if (!COMPUTE_NAMES.has(comm)) return null;
      const status = await readFile(`${directory}/status`, "utf8");
      const uid = Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]);
      const ticks = startTicks(await readFile(`${directory}/stat`, "utf8"));
      if (!Number.isInteger(uid) || ticks === null) return null;
      return {
        pid,
        uid,
        comm,
        startTicks: ticks,
        cgroup: await readFile(`${directory}/cgroup`, "utf8"),
      };
    },
    catch: fileFailure(directory),
  });
  if (result.isOk()) return Result.ok(result.value);
  const { error } = result;
  return error._tag === "FileAbsent" || error.code === "ESRCH"
    ? Result.ok(null)
    : Result.err(error);
}

/** The compute processes seen, and what could not be looked at: an empty list alone is not "none". */
export async function listProcesses(
  root = "/proc",
): Promise<{ processes: ComputeProcess[]; unread: FileUnusable[] }> {
  const names = await Result.tryPromise({
    try: () => readdir(root),
    catch: fileFailure(root),
  });
  const processes: ComputeProcess[] = [];
  const unread: FileUnusable[] = [];
  if (names.isErr() && names.error._tag === "FileUnusable")
    unread.push(names.error);
  const read = await Promise.all(
    names
      .unwrapOr([])
      .filter((name) => /^\d+$/u.test(name))
      .map((name) => readProcess(root, Number(name))),
  );
  for (const one of read) {
    if (one.isErr()) unread.push(one.error);
    else if (one.value !== null) processes.push(one.value);
  }
  for (const error of unread)
    process.stderr.write(`WARN process unreadable: ${error.message}\n`);
  return { processes, unread };
}

async function liveTargets(): Promise<StopTarget[]> {
  const { processes } = await listProcesses();
  return selectStopTargets(processes, process.getuid?.() ?? -1);
}

export function hasLiveBuildProcess(
  processes: ComputeProcess[],
  uid: number,
): boolean {
  return processes.some(
    (p) =>
      p.uid === uid &&
      (p.comm === "cargo" || p.comm === "rustc" || p.comm === "clippy-driver"),
  );
}

async function buildStillRunning(): Promise<boolean> {
  const { processes, unread } = await listProcesses();
  // What cannot be looked at may be a build: nothing is cleaned under it.
  return (
    unread.length > 0 ||
    hasLiveBuildProcess(processes, process.getuid?.() ?? -1)
  );
}

async function sameProcess(
  target: Extract<StopTarget, { kind: "pid" }>,
): Promise<boolean> {
  // An unreadable process cannot be shown to be the recorded one, so it is not signalled.
  const current = (await readProcess("/proc", target.pid)).match({
    ok: (found) => found,
    err: (error) => {
      process.stderr.write(`WARN process unreadable: ${error.message}\n`);
      return null;
    },
  });
  return (
    current !== null &&
    current.startTicks === target.startTicks &&
    current.comm === target.comm
  );
}

export type CapacityDecisionContext = {
  reason: "memory-emergency" | "disk-emergency" | "capacity-hold";
  disk_free_bytes: number | null;
  disk_deny_bytes: number | null;
  disk_stop_bytes: number | null;
  memory: HostMemory | null;
  recovery: MemoryRecovery | null;
  recordPath?: string;
};

export function capacityDecisionPath(): string {
  return join(
    process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local/state"),
    "dotfiles/capacity-decisions.jsonl",
  );
}

/** Flush the intent before acting: inability to record must never kill research. */
export async function recordCapacityDecision(
  decision: "STOP" | "HOLD",
  context: CapacityDecisionContext,
  target: StopTarget | null = null,
  signal: "TERM" | "KILL" | "unit-stop" | null = null,
): Promise<string> {
  const path = context.recordPath ?? capacityDecisionPath();
  let members: ComputeProcess[] = [];
  if (target?.kind === "unit") {
    members = (await listProcesses()).processes.filter((member) =>
      member.cgroup.split("/").some((part) => part.trim() === target.name),
    );
  }
  // For the record alone: an unreadable process is written down as unknown.
  const current =
    target?.kind === "pid"
      ? (await readProcess("/proc", target.pid)).unwrapOr(null)
      : (members[0] ?? null);
  const record = {
    schema: 1,
    time: Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
    decision,
    reason: context.reason,
    measurements: {
      disk_free_bytes: context.disk_free_bytes,
      windows_available_mb: context.memory?.availableMb ?? null,
      page_reads_s: context.memory?.pageReadsPerSecond ?? null,
    },
    thresholds: {
      disk_deny_bytes: context.disk_deny_bytes,
      disk_stop_bytes: context.disk_stop_bytes,
      memory_available_mb: MEMORY_AVAILABLE_EMERGENCY_MB,
      page_reads_s: HARD_PAGE_READS_EMERGENCY_PER_SECOND,
    },
    lever: context.recovery ?? {
      outcome: "not-tried",
      dropAttempted: false,
      emergencyOverride: false,
    },
    emergency_override_limit: EMERGENCY_CACHE_DROP_OVERRIDE_LIMIT,
    target: {
      pid: target?.kind === "pid" ? target.pid : (current?.pid ?? null),
      comm: target?.kind === "pid" ? target.comm : (current?.comm ?? null),
      cgroup: current?.cgroup.trim() ?? null,
      scope: target?.kind === "unit" ? target.name : null,
      start_ticks: target?.kind === "pid" ? target.startTicks : null,
      members: members.map(({ pid, comm, cgroup, startTicks: ticks }) => ({
        pid,
        comm,
        cgroup: cgroup.trim(),
        start_ticks: ticks,
      })),
    },
    signal,
    phase: "decision-before-action",
  };
  await mkdir(dirname(path), { recursive: true });
  await using file = await open(path, "a", 0o600);
  await file.appendFile(`${JSON.stringify(record)}\n`);
  await file.sync();
  await using directory = await open(dirname(path), "r");
  await directory.sync();
  return path;
}

const UNKNOWN_DECISION_CONTEXT: CapacityDecisionContext = {
  reason: "disk-emergency",
  disk_free_bytes: null,
  disk_deny_bytes: null,
  disk_stop_bytes: null,
  memory: null,
  recovery: null,
};

async function stopTarget(
  target: StopTarget,
  raw: Extract<StopTarget, { kind: "pid" }>[],
  context: CapacityDecisionContext,
): Promise<void> {
  if (target.kind === "unit") {
    const recordPath = await recordCapacityDecision(
      "STOP",
      context,
      target,
      "unit-stop",
    );
    const stopped = await Result.tryPromise({
      try: () =>
        runBounded(["systemctl", "--user", "stop", target.name], 25_000),
      catch: unrunnable,
    });
    const active = await Result.tryPromise({
      try: () =>
        runBounded(["systemctl", "--user", "is-active", target.name], 5_000),
      catch: unrunnable,
    });
    process.stdout.write(
      `STOP unit=${target.name} record=${recordPath} exit=${stopped.isOk() ? stopped.value.code : "error"} ` +
        `inactive=${active.isOk() && active.value.code !== 0 && !active.value.timedOut}\n`,
    );
    return;
  }
  if (!(await sameProcess(target))) return;
  const recordPath = await recordCapacityDecision(
    "STOP",
    context,
    target,
    "TERM",
  );
  if (!(await sameProcess(target))) return;
  const result = Result.try({
    try: () => process.kill(target.pid, "SIGTERM"),
    catch: signalRefused,
  });
  if (result.isOk()) {
    raw.push(target);
    process.stdout.write(
      `STOP pid=${target.pid} comm=${target.comm} signal=TERM record=${recordPath}\n`,
    );
    return;
  }
  process.stderr.write(
    `WARN pid=${target.pid} TERM failed: ${result.error.message}\n`,
  );
}

export async function stopCompute(
  targets: StopTarget[],
  context: CapacityDecisionContext = UNKNOWN_DECISION_CONTEXT,
): Promise<void> {
  if (targets.length === 0) {
    process.stderr.write("NO_TARGET no recognized compute process to stop\n");
    return;
  }
  const raw: Extract<StopTarget, { kind: "pid" }>[] = [];
  for (const target of targets) {
    await stopTarget(target, raw, context);
  }
  if (raw.length > 0) await Bun.sleep(1_000);
  if (
    await Promise.all(raw.map((target) => sameProcess(target))).then((states) =>
      states.some(Boolean),
    )
  )
    await Bun.sleep(9_000);
  for (const target of raw) {
    if (!(await sameProcess(target))) continue;
    const recordPath = await recordCapacityDecision(
      "STOP",
      context,
      target,
      "KILL",
    );
    if (!(await sameProcess(target))) continue;
    const result = Result.try({
      try: () => process.kill(target.pid, "SIGKILL"),
      catch: signalRefused,
    });
    if (result.isOk()) {
      process.stdout.write(
        `STOP pid=${target.pid} comm=${target.comm} signal=KILL record=${recordPath}\n`,
      );
    } else {
      process.stderr.write(
        `WARN pid=${target.pid} KILL failed: ${result.error.message}\n`,
      );
    }
  }
}

async function emergencyBuildReclaim(
  policy: Policy,
): Promise<Result<number, FreeSpaceUnreadable>> {
  // This is a regenerable Cargo target, never research output. It is cleaned only after the
  // emergency stop, and only after every observed Cargo/rustc/clippy process has exited.
  const project = join(homedir(), "Workspace/polysearch-rs");
  const manifest = join(project, "Cargo.toml");
  const found = await Result.tryPromise({
    try: () => access(manifest),
    catch: fileFailure(manifest),
  });
  if (found.isErr()) {
    process.stdout.write(
      found.error._tag === "FileAbsent"
        ? "BUILD_RECLAIM skip=project-absent\n"
        : `BUILD_RECLAIM skip=project-unreadable ${found.error.message}\n`,
    );
    return freeBytes(policy.path);
  }
  if (await buildStillRunning()) {
    process.stderr.write("BUILD_RECLAIM skip=build-still-running\n");
    return freeBytes(policy.path);
  }
  const mise = miseBinary();
  const beforeResult = await freeBytes(policy.path);
  if (beforeResult.isErr()) return Result.err(beforeResult.error);
  const before = beforeResult.value;
  const result = await Result.tryPromise({
    try: () =>
      runBounded([mise, "exec", "--", "cargo", "clean"], 300_000, project),
    catch: unrunnable,
  });
  const afterResult = await freeBytes(policy.path);
  if (afterResult.isErr()) return Result.err(afterResult.error);
  const after = afterResult.value;
  if (result.isErr() || result.value.code !== 0 || result.value.timedOut) {
    process.exitCode = 1;
  }
  process.stdout.write(
    `BUILD_RECLAIM exit=${result.isOk() ? result.value.code : "error"} ` +
      `host_delta=${gib(after - before)} ` +
      `detail=${JSON.stringify(result.isOk() ? result.value.output : result.error.message)}\n`,
  );
  return Result.ok(after);
}

/** Cooldown-bound cache drop above the emergency floor; it never stops compute. */
async function earlyCacheDrop(memory: HostMemory): Promise<MemoryRecovery> {
  return recoverMemoryEmergency({
    before: memory,
    beforeBuffCacheMb: await guestBuffCacheMb(),
    reason: "early",
    thresholdMb: MEMORY_EARLY_DROP_MB,
    isLeverAvailable: dropCacheLeverAvailable,
    startLever: startDropCacheLever,
    fallbackDrop: dropPageCache,
    fallbackWhenUnavailable: false,
    wait: () => Bun.sleep(2_000),
    measure: probeHostMemory,
    measureBuffCache: guestBuffCacheMb,
    canAttemptDrop: cacheDropAllowed,
    markDropAttempt: markCacheDropAttempt,
    isRestored: (after) =>
      after !== null && after.availableMb >= MEMORY_EARLY_DROP_MB,
    stopOnFailure: false,
    stopCompute: () => Promise.resolve(),
  });
}

async function main(): Promise<number> {
  let exitCode = 0;
  const parsed = cli({
    name: "wsl-capacity-recover.ts",
    strictFlags: true,

    parameters: [],
    flags: {
      dryRun: Boolean,
      config: { type: String, default: POLICY_PATH },
    },
    help: {
      description:
        "Check WSL host C: and memory once; reclaim safe caches and contain compute before exhaustion.",
    },
  });
  if (parsed._.length > 0) {
    process.stderr.write(`FATAL: Unexpected argument '${parsed._[0]}'\n`);
    return 2;
  }
  if (parsed.flags.config !== POLICY_PATH && parsed.flags.dryRun !== true) {
    process.stderr.write(
      "FATAL: --config override is permitted only with --dry-run\n",
    );
    return 2;
  }
  const policyResult = loadRecoveryPolicy(parsed.flags.config);
  if (policyResult.isErr()) {
    consola.error(`FATAL: ${policyResult.error.message}`);
    return 2;
  }
  const policy = policyResult.value;
  if (!process.platform.includes("linux") || !policy.path.startsWith("/mnt/")) {
    process.stderr.write("FATAL: WSL host path required\n");
    return 2;
  }
  const thresholdResult = tmpfsThreshold(process.env["TMPFS_RECLAIM_PERCENT"]);
  if (thresholdResult.isErr()) {
    process.stderr.write(`FATAL: ${thresholdResult.error.message}\n`);
    return 2;
  }
  if (
    parsed.flags.dryRun === true ||
    expiryIsDue(
      await readLastAttemptMs(EXPIRY_STAMP_PATH),
      Temporal.Now.instant().epochMilliseconds,
    )
  ) {
    if (parsed.flags.dryRun !== true) await markAttempt(EXPIRY_STAMP_PATH);
    if (!(await expireAndTell(parsed.flags.dryRun === true))) exitCode = 1;
  }
  // A dry run previews only: no recovery verdict, tmpfs action, or cache-drop stamp.
  if (parsed.flags.dryRun === true) return exitCode;
  await recoverTmpfsCapacity({
    thresholdPercent: thresholdResult.value,
    measure: measureTmpfs,
    runTarget: runTmpfsTarget,
    log: (message) => {
      process.stdout.write(message);
    },
    warn: (message) => {
      process.stderr.write(message);
    },
  });
  const initialFree = await freeBytes(policy.path);
  if (initialFree.isErr()) {
    consola.error(`FATAL: ${initialFree.error.message}`);
    return 2;
  }
  let free = initialFree.value;
  const memoryBefore = await probeHostMemory();
  if (memoryBefore === null) {
    consola.warn("WARN Windows memory could not be measured");
  } else {
    process.stdout.write(
      `MEMORY windows_available_mb=${memoryBefore.availableMb} page_reads_s=${memoryBefore.pageReadsPerSecond}\n`,
    );
  }
  const memoryPlan = memoryDropPlan(memoryBefore);
  const memoryLow = memoryPlan === "emergency";
  if (
    memoryBefore !== null &&
    memoryBefore.availableMb >= MEMORY_AVAILABLE_EMERGENCY_MB
  ) {
    await resetEmergencyCacheDrop();
  }
  const memoryAvailableLow = memoryPlan === "emergency" || memoryPlan === "low";
  const earlyMemory =
    memoryBefore !== null && memoryPlan === "early" ? memoryBefore : null;
  if (free >= policy.denyBytes && !memoryAvailableLow) {
    // Early drop runs without a HOLD verdict: a clear disk with a drop in progress stays OK.
    if (earlyMemory !== null) await earlyCacheDrop(earlyMemory);
    await writeRecoveryVerdict(
      recoveryVerdictRecord(
        "OK",
        false,
        memoryBefore,
        Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
      ),
    );
    process.stdout.write(
      `${memoryBefore === null ? "DISK_CLEAR_MEMORY_UNKNOWN" : "CLEAR"} host_free=${gib(free)}\n`,
    );
    return exitCode;
  }
  await writeRecoveryVerdict(
    recoveryVerdictRecord(
      "HOLD",
      memoryLow,
      memoryBefore,
      Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
    ),
  );
  const runReclaim = shouldReclaim(
    free,
    policy,
    await readLastAttemptMs(),
    Temporal.Now.instant().epochMilliseconds,
  );
  const diskEmergency = free < policy.stopBytes;
  let memoryStillLow = memoryAvailableLow;
  let memoryLatest = memoryBefore;
  // A holder object, not a bare `let`: the stop callback sets it, and TypeScript narrows a bare
  // `let` that is only assigned inside a callback to its initial `false`.
  const memoryStop = { performed: false };
  let recovery: MemoryRecovery | null = null;
  const decisionContext = (
    reason: CapacityDecisionContext["reason"],
  ): CapacityDecisionContext => ({
    reason,
    disk_free_bytes: free,
    disk_deny_bytes: policy.denyBytes,
    disk_stop_bytes: policy.stopBytes,
    memory: memoryLatest,
    recovery,
  });
  await recordCapacityDecision("HOLD", decisionContext("capacity-hold"));
  if (memoryLow && memoryBefore !== null) {
    const memoryResult = await recoverMemoryEmergency({
      before: memoryBefore,
      beforeBuffCacheMb: await guestBuffCacheMb(),
      thresholdMb: MEMORY_AVAILABLE_EMERGENCY_MB,
      isLeverAvailable: dropCacheLeverAvailable,
      startLever: startDropCacheLever,
      fallbackDrop: dropPageCache,
      wait: () => Bun.sleep(2_000),
      measure: probeHostMemory,
      measureBuffCache: guestBuffCacheMb,
      canAttemptDrop: cacheDropAllowed,
      claimEmergencyOverride: claimEmergencyCacheDrop,
      markDropAttempt: markCacheDropAttempt,
      stopCompute: async (result) => {
        recovery = result;
        memoryLatest = result.memoryAfter;
        memoryStop.performed = true;
        await stopCompute(
          await liveTargets(),
          decisionContext("memory-emergency"),
        );
      },
    });
    recovery = memoryResult;
    memoryStillLow =
      memoryResult.afterMb === null ||
      memoryResult.afterMb < MEMORY_AVAILABLE_EMERGENCY_MB;
    memoryLatest = memoryResult.memoryAfter;
  } else if (memoryBefore !== null && memoryAvailableLow) {
    const holdMemoryResult = await recoverMemoryEmergency({
      before: memoryBefore,
      beforeBuffCacheMb: await guestBuffCacheMb(),
      thresholdMb: MEMORY_AVAILABLE_EMERGENCY_MB,
      isLeverAvailable: dropCacheLeverAvailable,
      startLever: startDropCacheLever,
      fallbackDrop: dropPageCache,
      fallbackWhenUnavailable: false,
      wait: () => Bun.sleep(2_000),
      measure: probeHostMemory,
      measureBuffCache: guestBuffCacheMb,
      canAttemptDrop: cacheDropAllowed,
      markDropAttempt: markCacheDropAttempt,
      isRestored: (memory) =>
        memory !== null && memory.availableMb >= MEMORY_AVAILABLE_EMERGENCY_MB,
      stopOnFailure: false,
      stopCompute: () => Promise.resolve(),
    });
    memoryStillLow =
      holdMemoryResult.afterMb === null ||
      holdMemoryResult.afterMb < MEMORY_AVAILABLE_EMERGENCY_MB;
    memoryLatest = holdMemoryResult.memoryAfter;
    recovery = holdMemoryResult;
  } else if (earlyMemory !== null) {
    // Early band never sets memoryStillLow: the verdict stays as the disk and emergency rules decide.
    const earlyResult = await earlyCacheDrop(earlyMemory);
    memoryLatest = earlyResult.memoryAfter;
    recovery = earlyResult;
  }
  if (
    memoryLatest !== null &&
    memoryLatest.availableMb >= MEMORY_AVAILABLE_EMERGENCY_MB
  ) {
    await resetEmergencyCacheDrop();
  }
  if (diskEmergency) {
    // Stop the known writers before a potentially slow cache walk. Once C: is at this floor,
    // spending minutes scanning while they keep writing can exhaust Windows first.
    if (!memoryStop.performed)
      await stopCompute(await liveTargets(), decisionContext("disk-emergency"));
    const measured = await freeBytes(policy.path);
    if (measured.isErr()) {
      process.stderr.write(`FATAL: ${measured.error.message}\n`);
      return 2;
    }
    free = measured.value;
  }
  if (runReclaim) {
    const reclaimed = await reclaim(policy);
    if (reclaimed.isErr()) {
      process.stderr.write(`FATAL: ${reclaimed.error.message}\n`);
      return 2;
    }
    free = reclaimed.value.free;
    if (reclaimed.value.failures.length > 0) {
      process.stderr.write(
        `FAILED_STAGES ${reclaimed.value.failures.join("; ")}\n`,
      );
      exitCode = 1;
    }
  }
  if (!diskEmergency && free < policy.stopBytes) {
    await stopCompute(await liveTargets(), decisionContext("disk-emergency"));
    const measured = await freeBytes(policy.path);
    if (measured.isErr()) {
      process.stderr.write(`FATAL: ${measured.error.message}\n`);
      return 2;
    }
    free = measured.value;
  }
  if (diskEmergency && free < policy.denyBytes) {
    const reclaimed = await emergencyBuildReclaim(policy);
    if (reclaimed.isErr()) {
      process.stderr.write(`FATAL: ${reclaimed.error.message}\n`);
      return 2;
    }
    free = reclaimed.value;
  }
  if (free < policy.stopBytes) {
    // A service may have restarted while cleanup ran. Repeat the containment check.
    await stopCompute(await liveTargets(), decisionContext("disk-emergency"));
    const measured = await freeBytes(policy.path);
    if (measured.isErr()) {
      process.stderr.write(`FATAL: ${measured.error.message}\n`);
      return 2;
    }
    free = measured.value;
  }
  if (free < policy.denyBytes || memoryStillLow) {
    const recordPath = await recordCapacityDecision(
      "HOLD",
      decisionContext("capacity-hold"),
    );
    await writeRecoveryVerdict(
      recoveryVerdictRecord(
        "HOLD",
        memoryEmergency(memoryLatest),
        memoryLatest,
        Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
      ),
    );
    process.stdout.write(
      `HOLD disk_free=${gib(free)} deny_below=${gib(policy.denyBytes)} ` +
        `stop_below=${gib(policy.stopBytes)} memory_emergency=${memoryStillLow}; ` +
        `new compute must remain denied record=${recordPath}\n`,
    );
    return 1;
  }
  await writeRecoveryVerdict(
    recoveryVerdictRecord(
      "OK",
      false,
      memoryLatest,
      Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
    ),
  );
  process.stdout.write(`RECOVERED host_free=${gib(free)}\n`);
  return exitCode;
}

if (import.meta.main)
  process.exitCode = await main().catch((error: unknown) => {
    process.stderr.write(`FATAL: ${String(error)}\n`);
    return 2;
  });
