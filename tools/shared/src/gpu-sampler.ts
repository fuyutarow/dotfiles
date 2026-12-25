#!/usr/bin/env bun
// Sole nvidia-smi owner. Run this foreground entrypoint under the host's supervisor.
// Recover a crashed owner only after /proc proves both owner and driver absent.
// Retired owner directories prevent delayed reclaimers from moving a successor lock.
import { discard, peek } from "#src/peek.ts";
import { Result, TaggedError, errorMessage } from "#src/result.ts";
import { z, jsonOf } from "#src/zod.ts";
import { cli } from "cleye";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { plainHelp, printVersion } from "#src/cli.ts";
import {
  GPU_INTERVAL_MS,
  GpuDeviceSchema,
  GpuProcessSchema,
  BYTES_MAX,
  RETAIN_MS,
  gpuStatePath,
  readGpuState,
  type GpuState,
} from "#src/gpu-samples.ts";
import pkg from "#root/package.json" with { type: "json" };
import {
  collectGpuProcessIdentity,
  type IdentityIo,
} from "#src/gpu-process-identity.ts";
import {
  dxgEpisodeLogPath,
  recordDxgEpisodes,
  type DxgEpisodeOptions,
  type DxgEpisodeIo,
} from "#src/gpu-dxg-episodes.ts";
import { fileFailure, entryExists, exists } from "#src/files.ts";
import { run } from "#src/program.ts";

class SampleNotRecorded extends TaggedError("SampleNotRecorded")<{
  message: string;
}> {}

const tag = (xml: string, name: string): string | undefined =>
  new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1]?.trim();
const section = (xml: string, name: string): string =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(xml)?.[1] ?? "";
function quantity(text: string | undefined, unit: string): number | undefined {
  if (
    text === undefined ||
    !new RegExp(`^\\d+(?:\\.\\d+)?\\s*${unit}$`, "u").test(text)
  )
    return undefined;
  return Number(text.slice(0, -unit.length).trim());
}
function parseProcesses(body: string): GpuState["processes"] | undefined {
  const processes: GpuState["processes"] = [];
  for (const row of section(body, "processes").matchAll(
    /<process_info>([\s\S]*?)<\/process_info>/gu,
  )) {
    const processXml = row[1] ?? "";
    const pid = tag(processXml, "pid");
    const parsed = GpuProcessSchema.safeParse({
      pid: pid !== undefined && /^\d+$/u.test(pid) ? Number(pid) : undefined,
      usedMiB: quantity(tag(processXml, "used_memory"), "MiB") ?? null,
    });
    if (!parsed.success) return undefined;
    processes.push(parsed.data);
  }
  return processes;
}
/** One XML snapshot includes all devices and compute processes without a second probe. */
export function parseGpuXml(
  xml: string,
): Pick<GpuState, "devices" | "processes"> | undefined {
  if (!xml.includes("<nvidia_smi_log>")) return undefined;
  const devices: GpuState["devices"] = [];
  const processes: GpuState["processes"] = [];
  for (const match of xml.matchAll(/<gpu\s+id="[^"]*">([\s\S]*?)<\/gpu>/gu)) {
    const body = match[1] ?? "";
    const memory = section(body, "fb_memory_usage");
    const minor = tag(body, "minor_number");
    const device = GpuDeviceSchema.safeParse({
      id:
        minor !== undefined && /^\d+$/u.test(minor)
          ? Number(minor)
          : devices.length,
      totalMiB: quantity(tag(memory, "total"), "MiB"),
      usedMiB: quantity(tag(memory, "used"), "MiB"),
      utilPct: quantity(tag(section(body, "utilization"), "gpu_util"), "%"),
      powerWatts: quantity(tag(body, "power_draw"), "W"),
    });
    if (!device.success) return undefined;
    devices.push(device.data);
    const parsedProcesses = parseProcesses(body);
    if (parsedProcesses === undefined) return undefined;
    processes.push(...parsedProcesses);
  }
  return devices.length > 0 ? { devices, processes } : undefined;
}

/** Include zombies and D-state tasks. Never infer that timeout or SIGKILL reaped a child. */
export async function hostHasNvidiaSmi(procRoot = "/proc"): Promise<boolean> {
  if (process.platform !== "linux") return true; // no verified host process inventory: fail closed
  const names = await readdir(procRoot);
  const rows = await Promise.all(
    names
      .filter((n) => /^\d+$/u.test(n))
      .map(async (pid) => {
        const observed = await Result.tryPromise({
          try: async () => {
            const [comm, cmdline] = await Promise.all([
              readFile(join(procRoot, pid, "comm"), "utf8"),
              // The command name alone decides when the arguments are closed to us.
              peek(readFile(join(procRoot, pid, "cmdline"), "utf8"), ""),
            ]);
            const argv = cmdline.split("\0");
            return (
              comm.trim() === "nvidia-smi" ||
              argv.slice(0, 2).some((arg) => basename(arg) === "nvidia-smi")
            );
          },
          catch: fileFailure(join(procRoot, pid)),
        });
        if (observed.isOk()) return observed.value;
        return observed.error._tag !== "FileAbsent";
      }),
  );
  return rows.some(Boolean);
}
async function executable(
  path = process.env["PATH"] ?? "",
  fallbacks = ["/usr/lib/wsl/lib/nvidia-smi", "/usr/bin/nvidia-smi"],
): Promise<string | undefined> {
  for (const candidate of [
    ...path
      .split(":")
      .filter(Boolean)
      .map((p) => join(p, "nvidia-smi")),
    ...fallbacks,
  ]) {
    // Tried in turn: a candidate that cannot be run is passed over for the next one.
    if (
      await peek(
        access(candidate, constants.X_OK).then(() => true),
        false,
      )
    )
      return candidate;
  }
  return undefined;
}
async function writeState(path: string, state: GpuState): Promise<void> {
  // Additive diagnostics must never push a previously readable sample over the
  // reader's wire limit. Drop local rows first; preserve the raw GPU rows.
  let output = JSON.stringify(state);
  const identity = state.processIdentity;
  for (;;) {
    if (
      identity === undefined ||
      identity.processes.length === 0 ||
      (Buffer.byteLength(output) < BYTES_MAX &&
        Buffer.byteLength(JSON.stringify(identity)) <= 64 * 1024)
    )
      break;
    identity.processes.pop();
    identity.omittedProcesses++;
    output = JSON.stringify(state);
  }
  if (identity !== undefined && Buffer.byteLength(output) >= BYTES_MAX)
    output = JSON.stringify({ ...state, processIdentity: undefined });
  const temp = `${path}.${randomUUID()}.tmp`;
  await using _temp = {
    [Symbol.asyncDispose]: () => discard(temp),
  };
  await Bun.write(temp, `${output}\n`, { mode: 0o600 });
  await rename(temp, path);
}
async function boundedOutput(
  stream: ReadableStream<Uint8Array>,
): Promise<string | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) return Buffer.concat(chunks).toString();
    size += result.value.length;
    if (size > BYTES_MAX) {
      void reader.cancel();
      return undefined;
    }
    chunks.push(result.value);
  }
}
const OwnerSchema = z.object({
  pid: z.number().int().positive(),
  token: z.uuid(),
});
async function ownerPidGone(pid: number): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const result = await Result.tryPromise({
    try: () => access(`/proc/${pid}`),
    catch: fileFailure(`/proc/${pid}`),
  });
  return result.isErr() && result.error._tag === "FileAbsent";
}
// Whoever cannot move the lock into place, or tell its owner, does not get it; the next minute's run tries again.
const move = (from: string, to: string) =>
  peek(
    rename(from, to).then(() => true),
    false,
  );
async function acquireOwner(
  lock: string,
  procRoot?: string,
): Promise<(() => Promise<void>) | undefined> {
  const token = randomUUID();
  const candidate = `${lock}.candidate-${token}`;
  await mkdir(candidate, { mode: 0o700 });
  await using _candidate = {
    [Symbol.asyncDispose]: () =>
      rm(candidate, { recursive: true, force: true }),
  };
  await Bun.write(
    join(candidate, "owner.json"),
    JSON.stringify({ pid: process.pid, token }),
    { mode: 0o600 },
  );
  const take = () => move(candidate, lock);
  if ((await exists(lock)) || !(await take())) {
    const text = await peek(Bun.file(join(lock, "owner.json")).text(), "");
    const owner = jsonOf(OwnerSchema).safeParse(text);
    if (!owner.success || !(await ownerPidGone(owner.data.pid)))
      return undefined;
    if (await hostHasNvidiaSmi(procRoot)) return undefined;
    // All reclaimers of this owner use ONE nonempty destination. Keep it: a delayed
    // reclaimer must fail even if a successor has already acquired the live path.
    const retired = `${lock}.dead-${owner.data.token}`;
    if (!(await move(lock, retired)) || !(await take())) return undefined;
  }
  return async () => {
    // Move our directory off the live path before deleting its owner record.
    await rename(lock, candidate);
    await rm(candidate, { recursive: true, force: true });
  };
}
export type SamplerOptions = {
  /** Deterministic bounded proc-read seam; never used for GPU queries. */
  identityIo?: IdentityIo;
  statePath?: string;
  path?: string;
  fallbacks?: string[];
  timeoutMs?: number;
  /** Consecutive missed probe deadlines required before recording a GPU stall. */
  stallMisses?: number;
  procRoot?: string;
  /** Test seam for the flock slot directory; production uses XDG_RUNTIME_DIR. */
  slotDirectory?: string;
  /** Test seam for lslocks; production resolves it through PATH. */
  lslocksPath?: string;
  now?: () => number;
  /** Test seams for the bounded read-only dxg episode scan and log. */
  dxgLogPath?: string;
  dxgMaxTasks?: number;
  dxgBudgetMs?: number;
  dxgIo?: DxgEpisodeIo;
};

export type GpuSamplerCheckOptions = {
  statePath?: string;
  procRoot?: string;
};

const pausedReason = "probe paused: GPU job admitted";

function dxgOptions(
  options: SamplerOptions,
  statePath: string,
): DxgEpisodeOptions {
  return {
    logPath: options.dxgLogPath ?? dxgEpisodeLogPath(statePath),
    ...(options.procRoot === undefined ? {} : { procRoot: options.procRoot }),
    ...(options.dxgMaxTasks === undefined
      ? {}
      : { tasksMax: options.dxgMaxTasks }),
    ...(options.dxgBudgetMs === undefined
      ? {}
      : { budgetMs: options.dxgBudgetMs }),
    ...(options.dxgIo === undefined ? {} : { io: options.dxgIo }),
  };
}

/** Match agent-resource-run status: only lslocks rows on GPU slot files count. */
export async function gpuSlotHeld(
  options: SamplerOptions,
): Promise<
  | { slot: string; pid: number; error?: never }
  | false
  | { error: string; slot?: never; pid?: never }
> {
  if (process.platform !== "linux")
    return { error: "slot inventory requires Linux" };
  const runtimeRoot = process.env["XDG_RUNTIME_DIR"];
  const directory =
    options.slotDirectory ??
    (runtimeRoot !== undefined && runtimeRoot.startsWith("/")
      ? join(runtimeRoot, "agent-resource", "slots")
      : undefined);
  if (directory === undefined)
    return {
      error: "XDG_RUNTIME_DIR must name an absolute user runtime directory",
    };
  const names = await Result.tryPromise({
    try: () => readdir(directory),
    catch: fileFailure(directory),
  });
  if (names.isErr()) {
    // ENOTDIR reads as absent, but a file where the slot folder was meant is an inventory nobody can take.
    return names.error._tag === "FileAbsent" && !(await entryExists(directory))
      ? false
      : { error: `cannot read ${directory}: ${names.error.message}` };
  }
  const slots = new Set(
    names.value
      .filter((name) => /^gpu\.\d+\.\d+$/u.test(name))
      .map((name) => join(directory, name)),
  );
  if (slots.size === 0) return false;
  const binary = options.lslocksPath ?? "lslocks";
  const listed = await run(
    [binary, "--json", "--notruncate", "--output", "PID,PATH"],
    { timeoutMs: 5000 },
  );
  if (listed.isErr()) {
    const { error } = listed;
    if (error._tag === "ProgramAbsent")
      return { error: `cannot start ${binary}: ${error.message}` };
    if (error._tag !== "ProgramFailed") return { error: error.message };
    return {
      error: `${binary} exited ${error.exitCode}: ${error.stderr.trim()}`,
    };
  }
  const { stdout } = listed.value;
  const parsed = jsonOf(
    z.object({
      locks: z.array(
        z.object({
          path: z.string().nullable(),
          pid: z.number().int().positive(),
        }),
      ),
    }),
  ).safeParse(stdout.trim() === "" ? '{"locks":[]}' : stdout.trim());
  if (!parsed.success)
    return { error: `invalid ${binary} output: ${parsed.error.message}` };
  for (const row of parsed.data.locks) {
    if (row.path === null || !slots.has(row.path)) continue;
    return { slot: basename(row.path), pid: row.pid };
  }
  return false;
}

type ProcFinding = {
  dxgTasks: string[];
  zombies: Set<number>;
  errors: string[];
};

let hasUnknownFlag = false;
const unknownFlags: string[] = [];
function collectUnknownFlag(type: string, flag: string): boolean {
  if (type !== "unknown-flag") return false;
  hasUnknownFlag = true;
  unknownFlags.push(flag);
  return true;
}

function processState(statText: string): string | undefined {
  // comm is parenthesized and may itself contain spaces or closing parentheses.
  return /^\d+ \(.*\) ([A-Z]) /u.exec(statText)?.[1];
}

async function inspectProcesses(procRoot: string): Promise<ProcFinding> {
  const finding: ProcFinding = { dxgTasks: [], zombies: new Set(), errors: [] };
  if (process.platform !== "linux") {
    finding.errors.push("process inventory is available only on Linux");
    return finding;
  }
  const inventory = await Result.tryPromise({
    try: () => readdir(procRoot),
    catch: fileFailure(procRoot),
  });
  if (inventory.isErr()) {
    finding.errors.push(`cannot read ${procRoot}: ${inventory.error.message}`);
    return finding;
  }
  await Promise.all(
    inventory.value
      .filter((name) => /^\d+$/u.test(name))
      .map(async (pidText) => {
        const pid = Number(pidText);
        const stat = await Result.tryPromise({
          try: () => readFile(join(procRoot, pidText, "stat"), "utf8"),
          catch: fileFailure(join(procRoot, pidText, "stat")),
        });
        if (stat.isErr()) {
          if (stat.error._tag === "FileAbsent") return;
          finding.errors.push(
            `cannot read ${procRoot}/${pidText}/stat: ${stat.error.message}`,
          );
          return;
        }
        const state = processState(stat.value);
        if (state === undefined) {
          finding.errors.push(`cannot parse ${procRoot}/${pidText}/stat`);
          return;
        }
        if (state === "Z") finding.zombies.add(pid);
        if (state !== "D") return;
        const waitChannel = await Result.tryPromise({
          try: () => readFile(join(procRoot, pidText, "wchan"), "utf8"),
          catch: fileFailure(join(procRoot, pidText, "wchan")),
        });
        if (waitChannel.isErr()) {
          if (waitChannel.error._tag !== "FileAbsent")
            finding.errors.push(
              `cannot read ${procRoot}/${pidText}/wchan: ${waitChannel.error.message}`,
            );
          return;
        }
        const wchan = waitChannel.value.trim();
        if (/dxg/iu.test(wchan))
          finding.dxgTasks.push(
            `${pid} (wchan ${wchan !== "" ? wchan : "unknown"})`,
          );
        else if (wchan === "" || wchan === "0")
          finding.errors.push(
            `cannot identify wait channel for D-state process ${pid}`,
          );
      }),
  );
  return finding;
}

/** Read-only recovery gate. Every condition is independently reported for the owner. */
export async function checkGpuSampler(
  options: GpuSamplerCheckOptions = {},
): Promise<{ ok: boolean; failures: string[]; paused?: string }> {
  const path = options.statePath ?? gpuStatePath();
  const procRoot = options.procRoot ?? "/proc";
  const [state, proc] = await Promise.all([
    readGpuState(path),
    inspectProcesses(procRoot),
  ]);
  const failures: string[] = [];
  let paused: string | undefined;
  if (state?.paused === true && state.why !== undefined)
    failures.push(state.why);
  else if (state?.paused === true)
    paused = `${pausedReason} (slot ${state.holder?.slot ?? "unknown"}, PID ${state.holder?.pid ?? "unknown"})`;
  else if (state?.na === true && state.why === pausedReason) paused = state.why;

  if (proc.dxgTasks.length > 0)
    failures.push(`D-state process(es) in dxg: ${proc.dxgTasks.join(", ")}`);
  if (proc.errors.length > 0)
    failures.push(`process inventory incomplete: ${proc.errors.join("; ")}`);

  if (state === undefined) {
    failures.push(
      `GPU sampler state unavailable or invalid: ${path}`,
      "cannot verify GPU-holding zombies without a valid GPU sampler state",
      "last GPU probe did not succeed (state unavailable)",
      "cannot verify unresponsiveSince without a valid GPU sampler state",
    );
  } else {
    const gpuZombies = state.processes
      .map((gpuProcess) => gpuProcess.pid)
      .filter((pid) => proc.zombies.has(pid));
    if (gpuZombies.length > 0)
      failures.push(`GPU-holding zombie process(es): ${gpuZombies.join(", ")}`);
    if (proc.errors.length > 0 && state.processes.length > 0)
      failures.push(
        "cannot fully verify GPU-holding zombies because process inventory is incomplete",
      );
    const isPaused =
      state.paused === true ||
      (state.na === true && state.why === pausedReason);
    if (
      !isPaused &&
      (state.sampledAt === undefined ||
        state.sampledAt < state.attemptAt ||
        state.why !== undefined)
    )
      failures.push(
        "last GPU probe did not succeed (latest attempt has no successful sample)",
      );
    if (state.unresponsiveSince !== undefined)
      failures.push(`unresponsiveSince is set (${state.unresponsiveSince})`);
  }
  return {
    ok: failures.length === 0,
    failures,
    ...(paused === undefined ? {} : { paused }),
  };
}

export async function runGpuSampler(
  options: SamplerOptions = {},
): Promise<string> {
  const path = options.statePath ?? gpuStatePath();
  const lock = `${path}.lock`;
  const clock = options.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  await mkdir(dirname(path), { recursive: true });
  const release = await acquireOwner(lock, options.procRoot);
  if (release === undefined) return "refused: sampler lock exists";
  await using _lock = { [Symbol.asyncDispose]: release };
  const sampled = await Result.tryPromise({
    try: async () => {
      const previous = await readGpuState(path);
      if (previous === undefined && (await Bun.file(path).exists()))
        return "refused: corrupt sampler state";
      const now = clock();
      const base: GpuState = previous ?? {
        schema: 1,
        attemptAt: 0,
        devices: [],
        processes: [],
        samples: [],
      };
      if (await hostHasNvidiaSmi(options.procRoot)) {
        const consecutiveProbeMisses = (base.consecutiveProbeMisses ?? 0) + 1;
        const stalled = consecutiveProbeMisses >= (options.stallMisses ?? 2);
        await writeState(path, {
          ...base,
          attemptAt: now,
          consecutiveProbeMisses,
          ...(stalled
            ? {
                unresponsiveSince: base.unresponsiveSince ?? now,
                stallEvidence: `${consecutiveProbeMisses} consecutive sampler starts found nvidia-smi still running`,
              }
            : { unresponsiveSince: undefined, stallEvidence: undefined }),
        });
        return stalled
          ? "unresponsive: nvidia-smi persists"
          : "slow sample: nvidia-smi exists";
      }
      const slotHeld = await gpuSlotHeld(options);
      if (slotHeld !== false) {
        const unavailable = slotHeld.error !== undefined;
        const why = unavailable
          ? `probe paused: GPU slot state unavailable: ${slotHeld.error}`
          : pausedReason;
        await writeState(path, {
          ...base,
          attemptAt: now,
          sampledAt: now,
          lastProbeAt: base.lastProbeAt ?? base.sampledAt,
          paused: true,
          na: true,
          ...(unavailable
            ? { holder: undefined, why }
            : {
                sampledAt: now,
                lastProbeAt: base.lastProbeAt ?? base.sampledAt,
                paused: true,
                holder: slotHeld,
                why: undefined,
              }),
        });
        return why;
      }
      // A future timestamp also refuses: clock rollback must not bypass the minimum interval.
      if (
        previous !== undefined &&
        previous.na !== true &&
        now - Math.max(previous.attemptAt, previous.sampledAt ?? 0) <
          GPU_INTERVAL_MS
      )
        return "refused: 60s interval";
      const binary = await executable(options.path, options.fallbacks);
      if (binary === undefined) {
        await writeState(path, {
          ...base,
          attemptAt: now,
          why: "no nvidia-smi",
        });
        return "no nvidia-smi";
      }
      // Persist BEFORE spawn. A crash cannot erase the cooldown or make the old sample look live.
      const pending = {
        ...base,
        attemptAt: now,
        na: undefined,
        paused: undefined,
        holder: undefined,
        why: undefined,
      };
      await writeState(path, pending);
      // The sample is kept when the log beside it cannot be written; the journal says why.
      const episodes = (seenAt: number, probed: boolean) =>
        recordDxgEpisodes(dxgOptions(options, path), seenAt, probed).then(
          () => {},
          (cause: unknown) => {
            process.stderr.write(`dxg episodes: ${errorMessage(cause)}\n`);
          },
        );
      const signal = AbortSignal.timeout(options.timeoutMs ?? 20_000);
      const child = Bun.spawn([binary, "-q", "-x"], {
        stdout: "pipe",
        stderr: "ignore",
        signal,
        timeout: options.timeoutMs ?? 20_000,
        killSignal: "SIGKILL",
      });
      child.unref();
      const timedOut = new Promise<undefined>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve(undefined);
          },
          { once: true },
        );
      });
      const completed = Promise.all([boundedOutput(child.stdout), child.exited])
        .then(([output, exit]) =>
          exit === 0 && output !== undefined ? parseGpuXml(output) : undefined,
        )
        // An answer that cannot be read counts as a missed probe, like one that came too late.
        .catch(() => {});
      // Do not await exited after the deadline: an unkillable D-state process may never exit.
      const snapshot = await Promise.race([completed, timedOut]);
      if (snapshot === undefined || signal.aborted) {
        const failedAt = clock();
        await episodes(failedAt, false);
        const consecutiveProbeMisses = (base.consecutiveProbeMisses ?? 0) + 1;
        const stallMisses = options.stallMisses ?? 2;
        const stalled = consecutiveProbeMisses >= stallMisses;
        await writeState(path, {
          ...pending,
          attemptAt: failedAt,
          consecutiveProbeMisses,
          ...(stalled
            ? {
                unresponsiveSince: base.unresponsiveSince ?? clock(),
                stallEvidence: `${consecutiveProbeMisses} consecutive probe deadlines missed (deadline ${options.timeoutMs ?? 20_000} ms)`,
              }
            : { unresponsiveSince: undefined, stallEvidence: undefined }),
        });
        return stalled ? "unresponsive" : "slow sample";
      }
      const at = clock();
      const first = snapshot.devices[0];
      if (first === undefined) {
        await episodes(at, false);
        const consecutiveProbeMisses = (base.consecutiveProbeMisses ?? 0) + 1;
        const stalled = consecutiveProbeMisses >= (options.stallMisses ?? 2);
        await writeState(path, {
          ...pending,
          attemptAt: at,
          consecutiveProbeMisses,
          ...(stalled
            ? {
                unresponsiveSince: base.unresponsiveSince ?? at,
                stallEvidence: `${consecutiveProbeMisses} consecutive invalid probe results`,
              }
            : { unresponsiveSince: undefined, stallEvidence: undefined }),
        });
        return stalled ? "unresponsive" : "slow sample";
      }
      const sample = {
        ts: at,
        nextTs: at + GPU_INTERVAL_MS,
        utilPct: first.utilPct,
        memUsedGiB: first.usedMiB / 1024,
        memTotalGiB: first.totalMiB / 1024,
      };
      await episodes(at, true);
      const processIdentity = await collectGpuProcessIdentity(
        snapshot.processes,
        at,
        options,
      );
      await writeState(path, {
        schema: 1,
        attemptAt: now,
        na: undefined,
        lastProbeAt: at,
        paused: undefined,
        holder: undefined,
        sampledAt: at,
        consecutiveProbeMisses: 0,
        ...snapshot,
        processIdentity,
        samples: [
          ...base.samples.filter((s) => at - s.ts <= RETAIN_MS),
          sample,
        ].slice(-721),
      });
      return "sampled";
    },
    catch: (cause: unknown) =>
      new SampleNotRecorded({ message: errorMessage(cause) }),
  });
  return sampled.unwrapOr("unresponsive");
}
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (printVersion(pkg, "gpu-sampler", argv)) process.exit(0);
  const parsed = cli(
    {
      name: "gpu-sampler",
      version: pkg.version,
      help: { render: plainHelp },
      flags: {
        check: {
          type: Boolean,
          description: "Run the read-only recovery check",
        },
        version: { type: Boolean, alias: "V", description: "Show version" },
      },
      parameters: [],
      strictFlags: true,
      ignoreArgv: collectUnknownFlag,
    },
    undefined,
    argv,
  );
  if (
    hasUnknownFlag ||
    Object.keys(parsed.unknownFlags).length > 0 ||
    parsed._.length > 0
  ) {
    process.stderr.write(
      unknownFlags.length > 0
        ? `gpu-sampler: unknown option(s): ${unknownFlags.map((flag) => `-${flag}`).join(", ")}\n`
        : "Usage: bun gpu-sampler.ts [--check]\n",
    );
    process.exitCode = 2;
    return;
  }
  if (parsed.flags.check === true) {
    await reportCheck();
    return;
  }
  const result = await Result.tryPromise({
    try: () => runGpuSampler(),
    catch: (cause: unknown) =>
      new SampleNotRecorded({ message: errorMessage(cause) }),
  });
  if (result.isOk()) process.stdout.write(`${result.value}\n`);
  else {
    process.stderr.write(`GPU sampler: ${result.error.message}\n`);
    process.exitCode = 1;
  }
}

async function reportCheck(): Promise<void> {
  const result = await checkGpuSampler();
  if (result.ok) {
    process.stdout.write(
      result.paused === undefined
        ? "GPU sampler recovery check: OK\n"
        : `GPU sampler recovery check: OK (${result.paused})\n`,
    );
  } else {
    emitFailures(result.failures);
    process.exitCode = 1;
  }
}

function emitFailures(failures: string[]): void {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`);
}

if (import.meta.main) await main();
