#!/usr/bin/env bun
// Consumer: humans and agents running one RAM-bounded command; Linux fails closed.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, opendir, readFile, readdir, readlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { cli as cleyeCli } from "cleye";
import { createConsola } from "consola";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import {
  entryExists,
  fileFailure,
  type FileUnusable,
} from "@dotfiles/shared/src/files.ts";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import {
  GpuProcessIdentitySchema,
  gpuStatePath,
  readGpuState,
  type GpuState,
} from "@dotfiles/shared/src/gpu-samples.ts";
import { waitForRecoveryVerdict } from "#src/lib/recovery-verdict.ts";
import { statusCommand, statusHasOperands } from "#src/lib/status-command.ts";
import pkg from "#root/package.json" with { type: "json" };

import {
  DecisionRecord,
  currentDecision,
  withDecision,
  saveDecision,
  readDecision,
} from "#src/lib/decision-record.ts";

const consola = createConsola({ level: 4 });

const cli = standardCli(cleyeCli, pkg);
// Each tag is a refusal a caller acts on differently; `message` is the text printed for it.
// RequestRefused exits 2 (USAGE); every other refusal exits 70 (ERROR).
class RequestRefused extends TaggedError("RequestRefused")<{
  message: string;
}> {}
class RuntimeDirUnavailable extends TaggedError("RuntimeDirUnavailable")<{
  message: string;
}> {}
class StatusUnavailable extends TaggedError("StatusUnavailable")<{
  message: string;
}> {}
class SupervisorUnobserved extends TaggedError("SupervisorUnobserved")<{
  message: string;
}> {}
class TimestampRefused extends TaggedError("TimestampRefused")<{
  message: string;
}> {}
class ScopeCleanupFailed extends TaggedError("ScopeCleanupFailed")<{
  scope: string;
  message: string;
}> {}
class LaunchWaitFailed extends TaggedError("LaunchWaitFailed")<{
  message: string;
}> {}
class JobAborted extends TaggedError("JobAborted")<{ message: string }> {}
type RunError =
  | RequestRefused
  | RuntimeDirUnavailable
  | ScopeCleanupFailed
  | LaunchWaitFailed
  | JobAborted;
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const jobId = z
  .string()
  .max(80)
  .trim()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u);
const text = z.string().max(2000).trim().min(1);
const cpuDevice = z.strictObject({
  kind: z.literal("cpu"),
  gpu_status: z
    .enum(["compatible", "incompatible", "not-beneficial"])
    .default("not-beneficial"),
  gpu_vram_peak_bytes: positive.optional(),
  rationale: text.default("unspecified"),
});
const manifestSchema = z.strictObject({
  schema: z.literal(1),
  job_id: jobId,
  output_lock: jobId.optional(),
  run_class: z.enum(["pilot", "full", "test", "service"]).default("test"),
  admission_wait_s: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0),

  cpu_threads: positive.max(1024),
  processes: positive.max(4096),
  host_ram_peak_bytes: positive,
  memory_bound: text.default("unspecified"),
  device: z.union([
    cpuDevice,
    z.strictObject({
      kind: z.literal("gpu"),
      gpu_id: z.number().int().min(0).max(1024),
      vram_peak_bytes: positive,
    }),
  ]),
  scratch_bytes: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0),
  child_fanout: z.literal(0).default(0),
  compile_slots: z.preprocess(
    (value) => value ?? undefined,
    z.array(z.literal("julia-compile")).max(1).optional(),
  ),
  walltime_seconds: positive.max(86400),
  cleanup: z.strictObject({
    mode: z.literal("term-then-kill"),
    grace_seconds: positive.max(30),
  }),
});
export type ResourceManifest = Omit<
  z.output<typeof manifestSchema>,
  "admission_wait_s"
> & { admission_wait_s?: number };
export function validateManifest(
  input: unknown,
): Result<ResourceManifest, RequestRefused> {
  const parsed = manifestSchema.safeParse(input);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(new RequestRefused({ message: parsed.error.message }));
}
export type ManifestSource = { path: string; sha256: string };
const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export function manifestSourceFromBytes(
  path: string,
  bytes: Uint8Array,
): ManifestSource {
  return { path: resolve(path), sha256: digest(bytes) };
}
export type ExecutionResult = {
  ok: boolean;
  exitCode: number;
  reason?: string;
};
type ExecuteOptions = {
  cwd?: string;
  report?: (line: string) => void;
  manifestSource?: ManifestSource;
  recoveryWaitSeconds?: number;
};
const reportLine = (line: string) => process.stdout.write(`${line}\n`);
const failure = (
  code: number,
  message: string,
  report: (s: string) => void,
): ExecutionResult => {
  const record = currentDecision();
  if (record !== undefined) {
    record.reason = code === 70 ? "recovery-hold" : "admission-refused";
  }
  report(`${code === 70 ? "HOLD" : "DENY"} ${message}`);
  return { ok: false, exitCode: code, reason: "admission" };
};
async function output(argv: string[], timeout = 5000) {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", timeout });
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}
async function optionalText(
  path: string,
): Promise<Result<string | undefined, FileUnusable>> {
  const read = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  if (read.isOk()) return Result.ok(read.value);
  return read.error._tag === "FileAbsent"
    ? Result.ok(undefined)
    : Result.err(read.error);
}
const procState = (stat: string) => /^\d+ \(.*\) ([A-Za-z]) /u.exec(stat)?.[1];
// /proc/<id>/stat field 22 (starttime) is stable for one task incarnation.
const procStartTime = (stat: string) =>
  /^\d+ \(.*\) [A-Za-z] (.*)/u.exec(stat)?.[1]?.trim().split(/\s+/u)[18];
export const DXG_CONFIRMATION_INTERVAL_MS = 3_000;
export const DXG_CONFIRMATION_OBSERVATIONS = 10;
type ThreadGroup = {
  tgid: string;
  state: string;
  startTime: string | undefined;
  statPath: string;
};
type DStateCandidate =
  | {
      kind: "leader";
      pid: string;
      startTime: string;
      statPath: string;
      wchanPath: string;
      observedAt: number;
    }
  | {
      kind: "task";
      tgid: string;
      tid: string;
      leaderStartTime: string;
      taskStartTime: string;
      leaderStatPath: string;
      taskStatPath: string;
      wchanPath: string;
      initialWchan: "dxg" | "unavailable";
      observedAt: number;
    };
type DStateObservation = {
  candidate?: DStateCandidate;
  candidates?: DStateCandidate[];
  refusal?: string;
};
type GpuAdmissionOptions = {
  procRoot?: string;
  state?: Awaited<ReturnType<typeof readGpuState>>;
  readState?: () => Promise<GpuState | undefined>;
  currentScope?: string;
  currentReservationId?: string;
  admissionWaitS?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  // Compatibility for scope-entry callers; this no longer authorizes holder exclusion.
  cccHandoffHeld?: boolean;
  cccSupervisor?: () => Promise<
    { pid: number; startedAt: number } | null | undefined
  >;
};
// A numeric sampler PID alone cannot tie a reused local process to the GPU.
// Require the retained sample identity and live starttime, or a live dxg fd.
async function hasGpuTie(
  procRoot: string,
  pid: string,
  state: GpuState | undefined,
): Promise<boolean> {
  if (state?.processes.some((holder) => String(holder.pid) === pid) === true) {
    const identity = state.processIdentity;
    const rows =
      identity?.processes.filter(
        ({ rawDriverPid }) => String(rawDriverPid) === pid,
      ) ?? [];
    const row = rows.length === 1 ? rows[0] : undefined;
    const matched =
      identity?.sampleAt === state.sampledAt &&
      state.samples.some(({ ts }) => ts === identity?.sampleAt) &&
      row?.status === "read" &&
      row.local?.pid === Number(pid);
    const live = matched
      ? await optionalText(join(procRoot, pid, "stat"))
      : undefined;
    if (
      live?.isOk() === true &&
      live.value !== undefined &&
      live.value.startsWith(`${pid} (`) &&
      procStartTime(live.value) === row?.local?.starttime
    )
      return true;
  }
  const fdRoot = join(procRoot, pid, "fd");
  const descriptors = await Result.tryPromise({
    try: () => readdir(fdRoot),
    catch: fileFailure(fdRoot),
  });
  // Another user's descriptors are closed to us, so an unusable table claims no tie: the sampled identity above is the proof.
  if (descriptors.isErr()) return false;
  for (const fd of descriptors.value) {
    const link = join(fdRoot, fd);
    // A descriptor that closed or is closed to us proves no tie, for the same reason.
    const target = await Result.tryPromise({
      try: () => readlink(link),
      catch: fileFailure(link),
    });
    if (target.isOk() && target.value === "/dev/dxg") return true;
  }
  return false;
}
async function leaderDxgObservation(
  pid: string,
  statPath: string,
  wchanPath: string,
  initialStat: string,
  now: () => number,
  gpuTied: () => Promise<boolean>,
): Promise<DStateObservation> {
  const startTime = procStartTime(initialStat);
  if (startTime === undefined)
    return {
      refusal: `GPU process identity unavailable pid=${pid}; evidence=${statPath}`,
    };
  const channel = await optionalText(wchanPath);
  const wchan = channel.unwrapOr(undefined)?.trim();
  if (
    (wchan === undefined || wchan === "" || wchan === "0") &&
    !(await gpuTied())
  )
    return {};
  const current = await optionalText(statPath);
  if (current.isErr())
    return {
      refusal: `GPU D-state recheck unavailable pid=${pid}; evidence=${statPath}`,
    };
  if (current.value === undefined) return {};
  const currentState = procState(current.value);
  if (currentState === undefined)
    return {
      refusal: `GPU D-state recheck unavailable pid=${pid}; evidence=${statPath}`,
    };
  if (currentState !== "D" || procStartTime(current.value) !== startTime)
    return {};
  if (wchan === undefined || wchan === "" || wchan === "0")
    return {
      refusal: `GPU D-state wait channel unavailable pid=${pid}; evidence=${wchanPath}`,
    };
  if (!/dxg/iu.test(wchan)) return {};
  return {
    candidate: {
      kind: "leader",
      pid,
      startTime,
      statPath,
      wchanPath,
      observedAt: now(),
    },
  };
}
async function taskInventoryRefusal(
  taskRoot: string,
  leader: ThreadGroup,
): Promise<string | undefined> {
  const currentLeader = await optionalText(leader.statPath);
  if (currentLeader.isErr())
    return `GPU task inventory unavailable tgid=${leader.tgid} leader_state=${leader.state}; evidence=${taskRoot},${leader.statPath}`;
  const currentLeaderStat = currentLeader.value;
  if (currentLeaderStat === undefined) return undefined;
  const currentStartTime = procStartTime(currentLeaderStat);
  if (
    leader.startTime !== undefined &&
    currentStartTime !== undefined &&
    currentStartTime !== leader.startTime
  )
    return undefined;
  return `GPU task inventory unavailable tgid=${leader.tgid} leader_state=${leader.state}; evidence=${taskRoot},${leader.statPath}`;
}
async function taskDxgRefusal(
  leader: ThreadGroup,
  taskBase: string,
  tid: string,
  now: () => number,
  gpuTied: () => Promise<boolean>,
): Promise<DStateObservation> {
  const taskStatPath = join(taskBase, "stat");
  const taskStat = await optionalText(taskStatPath);
  if (taskStat.isErr())
    return {
      refusal: `GPU task state unreadable tgid=${leader.tgid} tid=${tid} leader_state=${leader.state}; evidence=${taskStatPath}`,
    };
  const taskStatText = taskStat.value;
  if (taskStatText === undefined) return {};
  const taskState = procState(taskStatText);
  if (taskState === undefined)
    return {
      refusal: `GPU task state invalid tgid=${leader.tgid} tid=${tid} leader_state=${leader.state}; evidence=${taskStatPath}`,
    };
  if (taskState !== "D") return {};
  const taskStartTime = procStartTime(taskStatText);
  if (taskStartTime === undefined)
    return {
      refusal: `GPU task identity unavailable tgid=${leader.tgid} tid=${tid} leader_state=${leader.state}; evidence=${taskStatPath}`,
    };
  const wchanPath = join(taskBase, "wchan");
  const channel = await optionalText(wchanPath);
  const wchan = channel.unwrapOr(undefined)?.trim();
  if (
    (wchan === undefined || wchan === "" || wchan === "0") &&
    !(await gpuTied())
  )
    return {};
  const currentTask = await optionalText(taskStatPath);
  if (currentTask.isErr())
    return {
      refusal: `GPU task D-state recheck unavailable tgid=${leader.tgid} tid=${tid} leader_state=${leader.state}; evidence=${taskStatPath}`,
    };
  const currentTaskStat = currentTask.value;
  if (currentTaskStat === undefined) return {};
  const currentTaskState = procState(currentTaskStat);
  if (currentTaskState !== "D") {
    if (currentTaskState !== undefined) return {};
    return {
      refusal: `GPU task D-state recheck unavailable tgid=${leader.tgid} tid=${tid} leader_state=${leader.state}; evidence=${taskStatPath}`,
    };
  }
  if (procStartTime(currentTaskStat) !== taskStartTime) return {};
  const currentLeader = await optionalText(leader.statPath);
  if (currentLeader.isErr())
    return {
      refusal: `GPU task leader recheck unavailable tgid=${leader.tgid} tid=${tid}; evidence=${leader.statPath}`,
    };
  const currentLeaderStat = currentLeader.value;
  if (currentLeaderStat === undefined) return {};
  const currentLeaderState = procState(currentLeaderStat);
  const currentLeaderStartTime = procStartTime(currentLeaderStat);
  if (
    currentLeaderState === undefined ||
    leader.startTime === undefined ||
    currentLeaderStartTime === undefined
  )
    return {
      refusal: `GPU task leader recheck unavailable tgid=${leader.tgid} tid=${tid}; evidence=${leader.statPath}`,
    };
  if (currentLeaderStartTime !== leader.startTime) return {};
  let initialWchan: "dxg" | "unavailable" | undefined;
  if (wchan === undefined || wchan === "" || wchan === "0")
    initialWchan = "unavailable";
  else if (/dxg/iu.test(wchan)) initialWchan = "dxg";
  if (initialWchan !== undefined)
    return {
      candidate: {
        kind: "task",
        tgid: leader.tgid,
        tid,
        leaderStartTime: leader.startTime,
        taskStartTime,
        leaderStatPath: leader.statPath,
        taskStatPath,
        wchanPath,
        initialWchan,
        observedAt: now(),
      },
    };
  return {};
}
async function taskGroupDxgRefusal(
  procRoot: string,
  leader: ThreadGroup,
  now: () => number,
  gpuTied: () => Promise<boolean>,
): Promise<DStateObservation> {
  const taskRoot = join(procRoot, leader.tgid, "task");
  const taskDirectory = await Result.tryPromise({
    try: () => opendir(taskRoot),
    catch: fileFailure(taskRoot),
  });
  if (taskDirectory.isErr()) {
    const refusal = await taskInventoryRefusal(taskRoot, leader);
    return refusal === undefined ? {} : { refusal };
  }
  const candidates: DStateCandidate[] = [];
  const scanned = await Result.tryPromise({
    try: async (): Promise<string | undefined> => {
      for await (const task of taskDirectory.value) {
        const tid = task.name;
        if (!/^\d+$/u.test(tid) || tid === leader.tgid) continue;
        const observation = await taskDxgRefusal(
          leader,
          join(taskRoot, tid),
          tid,
          now,
          gpuTied,
        );
        if (observation.refusal !== undefined) return observation.refusal;
        if (observation.candidate !== undefined)
          candidates.push(observation.candidate);
      }
      return undefined;
    },
    catch: fileFailure(taskRoot),
  });
  if (scanned.isErr()) {
    const refusal = await taskInventoryRefusal(taskRoot, leader);
    return refusal === undefined ? {} : { refusal };
  }
  if (scanned.value !== undefined) return { refusal: scanned.value };
  return { candidates };
}
async function confirmedLeaderDxgRefusal(
  candidate: Extract<DStateCandidate, { kind: "leader" }>,
): Promise<string | undefined> {
  const stat = await optionalText(candidate.statPath);
  if (stat.isErr())
    return `GPU D-state confirmation unavailable pid=${candidate.pid}; evidence=${candidate.statPath}`;
  if (stat.value === undefined) return undefined;
  const confirmedState = procState(stat.value);
  const confirmedStartTime = procStartTime(stat.value);
  if (confirmedState === undefined || confirmedStartTime === undefined)
    return `GPU D-state confirmation identity unavailable pid=${candidate.pid}; evidence=${candidate.statPath}`;
  if (confirmedState !== "D" || confirmedStartTime !== candidate.startTime)
    return undefined;
  const channel = await optionalText(candidate.wchanPath);
  const current = await optionalText(candidate.statPath);
  if (current.isErr())
    return `GPU D-state confirmation unavailable pid=${candidate.pid}; evidence=${candidate.statPath}`;
  if (current.value === undefined) return undefined;
  const currentState = procState(current.value);
  const currentStartTime = procStartTime(current.value);
  if (currentState === undefined || currentStartTime === undefined)
    return `GPU D-state confirmation identity unavailable pid=${candidate.pid}; evidence=${candidate.statPath}`;
  if (currentState !== "D" || currentStartTime !== candidate.startTime)
    return undefined;
  const wchan = channel.unwrapOr(undefined)?.trim();
  if (wchan === undefined || wchan === "" || wchan === "0")
    return `GPU D-state wait channel unavailable pid=${candidate.pid}; evidence=${candidate.wchanPath}`;
  if (!/dxg/iu.test(wchan)) return undefined;
  return `GPU persistent dxg stall pid=${candidate.pid} state=D wchan=${wchan}; observations=${DXG_CONFIRMATION_OBSERVATIONS} interval_ms>=${DXG_CONFIRMATION_INTERVAL_MS}; evidence=${candidate.statPath},${candidate.wchanPath}`;
}
async function confirmedTaskDxgRefusal(
  candidate: Extract<DStateCandidate, { kind: "task" }>,
): Promise<string | undefined> {
  const task = await optionalText(candidate.taskStatPath);
  if (task.isErr())
    return `GPU task D-state confirmation unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.taskStatPath}`;
  if (task.value === undefined) return undefined;
  const confirmedTaskState = procState(task.value);
  const confirmedTaskStartTime = procStartTime(task.value);
  if (confirmedTaskState === undefined || confirmedTaskStartTime === undefined)
    return `GPU task confirmation identity unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.taskStatPath}`;
  if (
    confirmedTaskState !== "D" ||
    confirmedTaskStartTime !== candidate.taskStartTime
  )
    return undefined;
  const leader = await optionalText(candidate.leaderStatPath);
  if (leader.isErr())
    return `GPU task leader confirmation unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.leaderStatPath}`;
  if (leader.value === undefined) return undefined;
  const confirmedLeaderState = procState(leader.value);
  const confirmedLeaderStartTime = procStartTime(leader.value);
  if (
    confirmedLeaderState === undefined ||
    confirmedLeaderStartTime === undefined
  )
    return `GPU task leader confirmation identity unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.leaderStatPath}`;
  if (confirmedLeaderStartTime !== candidate.leaderStartTime) return undefined;
  const channel = await optionalText(candidate.wchanPath);
  const [currentTask, currentLeader] = await Promise.all([
    optionalText(candidate.taskStatPath),
    optionalText(candidate.leaderStatPath),
  ]);
  if (currentTask.isErr())
    return `GPU task D-state confirmation unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.taskStatPath}`;
  if (currentLeader.isErr())
    return `GPU task leader confirmation unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.leaderStatPath}`;
  if (currentTask.value === undefined || currentLeader.value === undefined)
    return undefined;
  const currentTaskState = procState(currentTask.value);
  const currentTaskStartTime = procStartTime(currentTask.value);
  if (currentTaskState === undefined || currentTaskStartTime === undefined)
    return `GPU task confirmation identity unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.taskStatPath}`;
  const currentLeaderState = procState(currentLeader.value);
  const currentLeaderStartTime = procStartTime(currentLeader.value);
  if (currentLeaderState === undefined || currentLeaderStartTime === undefined)
    return `GPU task leader confirmation identity unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.leaderStatPath}`;
  if (
    currentTaskState !== "D" ||
    currentTaskStartTime !== candidate.taskStartTime ||
    currentLeaderStartTime !== candidate.leaderStartTime
  )
    return undefined;
  const wchan = channel.unwrapOr(undefined)?.trim();
  if (wchan === undefined || wchan === "" || wchan === "0") {
    if (candidate.initialWchan === "unavailable")
      return `GPU persistent D-state wait channel unavailable tgid=${candidate.tgid} tid=${candidate.tid} leader_state=${currentLeaderState} task_state=D; observations=${DXG_CONFIRMATION_OBSERVATIONS} interval_ms>=${DXG_CONFIRMATION_INTERVAL_MS}; evidence=${candidate.leaderStatPath},${candidate.taskStatPath},${candidate.wchanPath}`;
    return `GPU task D-state wait channel unavailable tgid=${candidate.tgid} tid=${candidate.tid}; evidence=${candidate.wchanPath}`;
  }
  if (!/dxg/iu.test(wchan)) return undefined;
  if (candidate.initialWchan === "unavailable")
    return `GPU persistent D-state mixed wait-channel evidence tgid=${candidate.tgid} tid=${candidate.tid} leader_state=${currentLeaderState} task_state=D initial_wchan=unavailable confirmed_wchan=${wchan}; observations=${DXG_CONFIRMATION_OBSERVATIONS} interval_ms>=${DXG_CONFIRMATION_INTERVAL_MS}; evidence=${candidate.leaderStatPath},${candidate.taskStatPath},${candidate.wchanPath}`;
  return `GPU persistent dxg stall tgid=${candidate.tgid} tid=${candidate.tid} leader_state=${currentLeaderState} task_state=D wchan=${wchan}; observations=${DXG_CONFIRMATION_OBSERVATIONS} interval_ms>=${DXG_CONFIRMATION_INTERVAL_MS}; evidence=${candidate.leaderStatPath},${candidate.taskStatPath},${candidate.wchanPath}`;
}
async function confirmedDxgRefusal(
  candidate: DStateCandidate,
): Promise<string | undefined> {
  return candidate.kind === "leader"
    ? confirmedLeaderDxgRefusal(candidate)
    : confirmedTaskDxgRefusal(candidate);
}
async function confirmedDxgCandidates(
  candidates: readonly DStateCandidate[],
  now: () => number,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<string | undefined> {
  if (candidates.length === 0) return undefined;
  // Confirm the observation over the bounded window for advisory evidence only.
  let remaining = candidates;
  let refusal: string | undefined;
  for (let round = 1; round < DXG_CONFIRMATION_OBSERVATIONS; round += 1) {
    await sleep(DXG_CONFIRMATION_INTERVAL_MS);
    const observed = await stillStalled(remaining, round, now);
    if (observed.stalled.length === 0) return undefined;
    remaining = observed.stalled;
    refusal = observed.refusal;
  }
  return refusal;
}
async function stillStalled(
  candidates: readonly DStateCandidate[],
  round: number,
  now: () => number,
): Promise<{ stalled: DStateCandidate[]; refusal: string | undefined }> {
  const stalled: DStateCandidate[] = [];
  let refusal: string | undefined;
  for (const candidate of candidates) {
    if (now() - candidate.observedAt < DXG_CONFIRMATION_INTERVAL_MS * round)
      continue;
    const confirmed = await confirmedDxgRefusal(candidate);
    if (confirmed === undefined) continue;
    stalled.push(candidate);
    refusal = confirmed;
  }
  return { stalled, refusal };
}
async function policy() {
  const path =
    process.env["AGENT_RESOURCE_POLICY"] ??
    join(REPO_ROOT, "tools/agent-resource-run/resource-policy.toml");
  if (!isAbsolute(path))
    return Result.err(
      new RequestRefused({ message: "AGENT_RESOURCE_POLICY must be absolute" }),
    );
  const contents = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  if (contents.isErr())
    return Result.err(
      new RequestRefused({ message: `cannot read policy ${path}` }),
    );
  const toml = Result.try({
    try: () => Bun.TOML.parse(contents.value),
    catch: () => new RequestRefused({ message: `invalid policy TOML ${path}` }),
  });
  if (toml.isErr()) return Result.err(toml.error);
  const parsed = z
    .object({
      schema: z.literal(1),
      gpu_max_concurrent_jobs: positive.max(1024),
      memory_high_fraction: z.number().gt(0).lt(1),
      gpu_partition_device: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(0),
      gpu_partition_ccc_mib: z
        .number()
        .int()
        .min(1)
        .max(1024 * 1024),
      // Preserve the established policy default for older policy files.
      gpu_safety_mib: positive
        .max(1024 * 1024)
        .optional()
        .default(512),
    })
    .safeParse(toml.value);
  if (!parsed.success)
    return Result.err(
      new RequestRefused({
        message: `invalid policy ${path}: ${parsed.error.message}`,
      }),
    );
  return Result.ok(parsed.data);
}
function runtimeDirectory(): Result<string, RuntimeDirUnavailable> {
  const root = process.env["XDG_RUNTIME_DIR"];
  if (root === undefined || !isAbsolute(root))
    return Result.err(
      new RuntimeDirUnavailable({
        message: "XDG_RUNTIME_DIR must name the user runtime directory",
      }),
    );
  return Result.ok(join(root, "agent-resource"));
}
// Diagnostic only: local proc observations cannot establish the driver's namespace.
function samplerProvenance(state: GpuState, pid: number): string {
  const sample = `sampled_at=${state.sampledAt ?? "unknown"}`;
  if (state.processIdentity === undefined)
    return `${sample} sampler_identity=legacy-missing`;
  const parsed = GpuProcessIdentitySchema.safeParse(state.processIdentity);
  if (!parsed.success) return `${sample} sampler_identity=invalid`;
  const identity = parsed.data;
  const source = `${sample} identity_sample_at=${identity.sampleAt} driver_binding=unknown`;
  if (identity.sampleAt !== state.sampledAt)
    return `${source} sampler_identity=sample-mismatch`;
  if (!state.samples.some(({ ts }) => ts === identity.sampleAt))
    return `${source} sampler_identity=sample-not-retained`;
  const rows = identity.processes.filter(
    ({ rawDriverPid }) => rawDriverPid === pid,
  );
  const row = rows[0];
  if (rows.length !== 1 || row === undefined)
    return `${source} sampler_identity=row-unavailable omitted_processes=${identity.omittedProcesses} matching_rows=${rows.length}`;
  if (
    identity.captureStartedAt > identity.captureFinishedAt ||
    row.captureStartedAt < identity.captureStartedAt ||
    row.captureFinishedAt > identity.captureFinishedAt ||
    row.captureStartedAt > row.captureFinishedAt
  )
    return `${source} sampler_identity=invalid-capture-window`;
  const local = row.local;
  const localText =
    local === undefined
      ? ""
      : ` local_pid=${local.pid} local_tgid=${local.tgid} local_nspid=${local.nspid.join(",")} local_starttime=${local.starttime.slice(0, 64)}`;
  // Do not print raw stat/status/namespace/boot values or unrelated process rows.
  return `${source} sampler_identity=sample-correlated capture_ms=${identity.captureStartedAt}..${identity.captureFinishedAt} row_capture_ms=${row.captureStartedAt}..${row.captureFinishedAt} local_observation=${row.status} before=${row.before.status} after=${row.after.status} process_status=${row.processStatus.status} namespace=${row.namespace.status} boot_id=${identity.bootId.status} sampler_collector_pid=${identity.collector.rawDriverPid} collector_observation=${identity.collector.status}${localText}`;
}

async function cccSupervisor(): Promise<{
  pid: number;
  startedAt: number;
} | null> {
  const result = await output([
    "systemctl",
    "--user",
    "--timestamp=us+utc",
    "show",
    "ccc-daemon.service",
    "--property=MainPID,ExecMainStartTimestamp",
  ]);
  if (result.code !== 0) return null;
  const pid = Number(/^MainPID=(\d+)$/mu.exec(result.stdout)?.[1]);
  const timestamp =
    /^ExecMainStartTimestamp=\S+ (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?) UTC$/mu.exec(
      result.stdout,
    );
  if (timestamp === null || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const started = Result.try({
    try: () => Temporal.Instant.from(`${timestamp[1]}T${timestamp[2]}Z`),
    catch: (cause: unknown) =>
      new TimestampRefused({ message: errorMessage(cause) }),
  });
  if (started.isErr()) return null;
  return { pid, startedAt: started.value.epochMilliseconds };
}

// Recognize only a live, sample-correlated child of the current ccc supervisor.
// Absence or PID reuse is never release proof.
async function residentCccWorker(
  state: GpuState,
  pid: number,
  procRoot: string,
  options: GpuAdmissionOptions,
) {
  const parsed = GpuProcessIdentitySchema.safeParse(state.processIdentity);
  if (!parsed.success) return false;
  const identity = parsed.data;
  const rows = identity.processes.filter((row) => row.rawDriverPid === pid);
  const row = rows[0];
  if (
    identity.sampleAt !== state.sampledAt ||
    rows.length !== 1 ||
    row === undefined ||
    !state.samples.some(({ ts }) => ts === identity.sampleAt)
  )
    return false;
  if (
    row.status !== "read" ||
    row.before.status !== "read" ||
    row.after.status !== "read" ||
    row.processStatus.status !== "read" ||
    row.local?.pid !== pid ||
    row.local.tgid !== pid ||
    row.local.nspid.length !== 1 ||
    row.local.nspid[0] !== pid ||
    !row.before.value.startsWith(`${pid} (`) ||
    !row.after.value.startsWith(`${pid} (`) ||
    procStartTime(row.before.value) !== row.local.starttime ||
    procStartTime(row.after.value) !== row.local.starttime ||
    identity.captureStartedAt > row.captureStartedAt ||
    row.captureStartedAt > row.captureFinishedAt ||
    row.captureFinishedAt > identity.captureFinishedAt
  )
    return false;
  const parent = /^\d+ \(.*\) [A-Za-z] (\d+) /u;
  const parentPid = Number(parent.exec(row.before.value)?.[1]);
  if (
    !Number.isSafeInteger(parentPid) ||
    parentPid <= 0 ||
    Number(parent.exec(row.after.value)?.[1]) !== parentPid ||
    Number(/^PPid:\s+(\d+)$/mu.exec(row.processStatus.value)?.[1]) !== parentPid
  )
    return false;
  const supervisor = await Result.tryPromise({
    try: options.cccSupervisor ?? cccSupervisor,
    catch: (cause: unknown) =>
      new SupervisorUnobserved({ message: errorMessage(cause) }),
  });
  if (
    supervisor.isErr() ||
    supervisor.value === null ||
    supervisor.value === undefined ||
    supervisor.value.pid !== parentPid ||
    supervisor.value.startedAt >= identity.sampleAt
  )
    return false;
  const boot = await optionalText(join(procRoot, "sys/kernel/random/boot_id"));
  if (
    identity.bootId.status !== "read" ||
    boot.isErr() ||
    boot.value?.trim() !== identity.bootId.value.trim()
  )
    return false;
  const base = join(procRoot, String(pid));
  const before = await optionalText(join(base, "stat"));
  const [cgroup, holderStatus] = await Promise.all([
    optionalText(join(base, "cgroup")),
    optionalText(join(base, "status")),
  ]);
  const after = await optionalText(join(base, "stat"));
  if (before.isErr() || after.isErr() || cgroup.isErr() || holderStatus.isErr())
    return false;
  const processStatus = holderStatus.value;
  if (
    before.value === undefined ||
    after.value === undefined ||
    processStatus === undefined
  )
    return false;
  return (
    procStartTime(before.value) === row.local.starttime &&
    procStartTime(after.value) === row.local.starttime &&
    Number(parent.exec(before.value)?.[1]) === supervisor.value.pid &&
    Number(parent.exec(after.value)?.[1]) === supervisor.value.pid &&
    procState(before.value) !== "Z" &&
    procState(after.value) !== "Z" &&
    /^Pid:\s+(\d+)$/mu.exec(processStatus)?.[1] === String(pid) &&
    /^Tgid:\s+(\d+)$/mu.exec(processStatus)?.[1] === String(pid) &&
    /^NSpid:\s+(\d+)\s*$/mu.exec(processStatus)?.[1] === String(pid) &&
    cgroup.value
      ?.split("\n")
      .some(
        (line) =>
          line.startsWith("0::/") &&
          line.slice(4).split("/").includes("ccc-daemon.service"),
      ) === true
  );
}

/** Record proc suspicion; refuse owner incidents and excess declared VRAM. */
export async function gpuAdmissionRefusal(
  deviceRequest: { gpu_id: number; vram_peak_bytes: number },
  safetyMiB: number,
  options: GpuAdmissionOptions = {},
): Promise<string | undefined> {
  const procRoot = options.procRoot ?? "/proc";
  const now = options.now ?? (() => performance.now());
  const sleep =
    options.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  // Tests may inject a state reader; production always re-reads the owner file.
  const readState =
    options.readState ??
    (options.state === undefined
      ? readGpuState
      : () => Promise.resolve(options.state));
  const initialState = options.state ?? (await readState());
  const procEntries = await Result.tryPromise({
    try: () => readdir(procRoot),
    catch: fileFailure(procRoot),
  });
  async function dxgSuspicion(): Promise<string | undefined> {
    const candidates: DStateCandidate[] = [];
    // Inspect live process state independently of the sampler's paused/cache state.
    // This is host-wide: a dxg wait outside a runner scope can stall this GPU too.
    if (procEntries.isErr())
      return `GPU process inventory unavailable; evidence=${procRoot}`;
    for (const entry of procEntries.unwrapOr([])) {
      if (!/^\d+$/u.test(entry)) continue;
      const base = join(procRoot, entry);
      const statPath = join(base, "stat");
      const stat = await optionalText(statPath);
      if (stat.isErr())
        return `GPU process state unreadable pid=${entry}; evidence=${statPath}`;
      if (stat.value === undefined) continue; // Exited after inventory.
      // comm may contain spaces and closing parentheses.
      const processState = procState(stat.value);
      if (processState === undefined)
        return `GPU process state invalid pid=${entry}; evidence=${statPath}`;
      if (processState !== "D") continue;
      const observation = await leaderDxgObservation(
        entry,
        statPath,
        join(base, "wchan"),
        stat.value,
        now,
        () => hasGpuTie(procRoot, entry, initialState),
      );
      if (observation.refusal !== undefined) return observation.refusal;
      if (observation.candidate !== undefined)
        candidates.push(observation.candidate);
    }
    // A D-state thread can hide below a Z or otherwise non-D thread-group leader.
    // Each task directory is short-lived; this scan retains no host-wide task inventory.
    for (const entry of procEntries.unwrapOr([])) {
      if (!/^\d+$/u.test(entry)) continue;
      const leaderStatPath = join(procRoot, entry, "stat");
      const leaderStat = await optionalText(leaderStatPath);
      if (leaderStat.isErr())
        return `GPU task leader state unreadable tgid=${entry}; evidence=${leaderStatPath}`;
      if (leaderStat.value === undefined) continue;
      const leaderState = procState(leaderStat.value);
      if (leaderState === undefined)
        return `GPU task leader state invalid tgid=${entry}; evidence=${leaderStatPath}`;
      const observation = await taskGroupDxgRefusal(
        procRoot,
        {
          tgid: entry,
          state: leaderState,
          startTime: procStartTime(leaderStat.value),
          statPath: leaderStatPath,
        },
        now,
        () => hasGpuTie(procRoot, entry, initialState),
      );
      if (observation.refusal !== undefined) return observation.refusal;
      candidates.push(...(observation.candidates ?? []));
    }
    const confirmation = await confirmedDxgCandidates(candidates, now, sleep);
    return confirmation;
  }
  const suspicion = await dxgSuspicion();
  if (suspicion !== undefined) {
    const record = currentDecision();
    if (record !== undefined) {
      record.reason = "dxg-suspected";
    }
    consola.warn(
      `WARN dxg-suspected: ${suspicion}; admitting subject to owner/capacity checks`,
    );
  }
  const fresh = await readState();
  if (fresh === undefined)
    return `GPU owner state unavailable; evidence=${gpuStatePath()}`;
  if (fresh.unresponsiveSince !== undefined) {
    // The fresh latch has decided refusal; subsequent reads enrich diagnostics only.
    const holders = await Promise.all(
      fresh.processes.map(async ({ pid }) => {
        const command = (
          await optionalText(join(procRoot, String(pid), "cmdline"))
        ).unwrapOr(undefined);
        return `${pid} ${command?.replaceAll("\0", " ").trim() ?? "[exited or unavailable]"}`;
      }),
    );
    return `GPU stall recorded since ${fresh.unresponsiveSince}; evidence=${gpuStatePath()}: ${fresh.stallEvidence ?? fresh.why ?? "unresponsiveSince set"}; GPU-holding pids: ${holders.length > 0 ? holders.join("; ") : "none recorded"}`;
  }
  const state = fresh;
  const device = state.devices.find(({ id }) => id === deviceRequest.gpu_id);
  if (device === undefined)
    return `GPU device ${deviceRequest.gpu_id} capacity unavailable; evidence=${gpuStatePath()}`;

  const config = await policy();
  if (config.isErr())
    return `GPU partition policy unavailable: ${config.error.message}`;
  const cccBytes =
    config.value.gpu_partition_device === deviceRequest.gpu_id
      ? config.value.gpu_partition_ccc_mib * 1024 ** 2
      : 0;
  if (procEntries.isErr())
    return `GPU reservation capacity unavailable; evidence=${procRoot}`;
  const scopes = new Map<string, number>();
  const admittedScopes = new Set<string>();
  for (const entry of procEntries.unwrapOr([])) {
    if (!/^\d+$/u.test(entry)) continue;
    const base = join(procRoot, entry);
    const [cgroup, environ] = await Promise.all([
      optionalText(join(base, "cgroup")),
      optionalText(join(base, "environ")),
    ]);
    const cgroupText = cgroup.unwrapOr(undefined);
    const scope = cgroupText?.match(
      /(?:^|\/)(agent-resource-[^/\n]+\.scope)(?:$|\n)/mu,
    )?.[1];
    if (scope === undefined || scopes.has(scope)) continue;
    const receiptText = environ
      .unwrapOr(undefined)
      ?.split("\0")
      .find((value) => value.startsWith("AGENT_RESOURCE_ADMISSION_RECEIPT="))
      ?.slice("AGENT_RESOURCE_ADMISSION_RECEIPT=".length);
    const receipt =
      receiptText === undefined
        ? undefined
        : jsonOf(
            z.object({
              device: z
                .object({
                  kind: z.unknown().optional(),
                  gpu_id: z.unknown().optional(),
                  vram_peak_bytes: z.unknown().optional(),
                })
                .optional(),
              reservation_id: z.string().optional(),
            }),
          ).safeParse(receiptText);
    const gpuReceipt =
      receipt !== undefined && receipt.success
        ? receipt.data.device
        : undefined;
    if (gpuReceipt === undefined || gpuReceipt.kind !== "gpu") continue;
    if (
      typeof gpuReceipt.gpu_id !== "number" ||
      !Number.isSafeInteger(gpuReceipt.gpu_id) ||
      typeof gpuReceipt.vram_peak_bytes !== "number" ||
      !Number.isSafeInteger(gpuReceipt.vram_peak_bytes) ||
      gpuReceipt.vram_peak_bytes <= 0
    )
      return `GPU scope receipt invalid scope=${scope}; evidence=${join(base, "environ")}`;
    const reservationId =
      receipt?.success === true
        ? (receipt.data.reservation_id ?? scope)
        : scope;
    const admittedBytes =
      gpuReceipt.gpu_id === deviceRequest.gpu_id
        ? gpuReceipt.vram_peak_bytes
        : 0;
    const existingBytes = scopes.get(reservationId);
    if (existingBytes !== undefined && existingBytes !== admittedBytes)
      return `GPU reservation receipt mismatch reservation=${reservationId}; evidence=${join(base, "environ")}`;
    scopes.set(reservationId, admittedBytes);
    admittedScopes.add(scope);
  }
  // Holder identity is advisory: on WSL the driver reports PIDs that the Linux
  // PID namespace cannot resolve, so refusing on them blocks every concurrent job.
  // Admission rests on the declared VRAM budget and fresh owner incident signal.
  const sampled = state;
  for (const { pid } of sampled.processes) {
    const problem = await holderIdentityProblem(sampled, pid);
    if (problem !== undefined)
      consola.warn(
        `WARN GPU holder check is advisory, not refusing: ${problem}`,
      );
  }
  async function holderIdentityProblem(
    sample: typeof sampled,
    pid: number,
  ): Promise<string | undefined> {
    if (
      cccBytes > 0 &&
      (await residentCccWorker(sample, pid, procRoot, options))
    )
      return undefined;
    const base = join(procRoot, String(pid));
    const statPath = join(base, "stat");
    // Sampler provenance is diagnostic only. Two local observations can reject
    // reuse, but absence cannot prove driver exit while driver binding is unknown.
    const before = await optionalText(statPath);
    const [cgroup, processStatus] = await Promise.all([
      optionalText(join(base, "cgroup")),
      optionalText(join(base, "status")),
    ]);
    const after = await optionalText(statPath);
    const evidence = `${statPath},${join(base, "status")},${join(base, "cgroup")}`;
    const provenance = samplerProvenance(sample, pid);
    const uncertain = (reason: string) =>
      `GPU holder identity unverified pid=${pid} reason=${reason}; sampled_namespace=unknown; ${provenance}; evidence=${evidence}`;
    if (before.isErr() || after.isErr()) return uncertain("stat-unreadable");
    if (before.value === undefined || after.value === undefined)
      return uncertain(
        before.value !== undefined
          ? "gone-during-check"
          : "absent-or-pid-namespace-mismatch",
      );
    const startTime = procStartTime(before.value);
    if (
      startTime === undefined ||
      !/^\d+$/u.test(startTime) ||
      procStartTime(after.value) === undefined ||
      !before.value.startsWith(`${pid} (`) ||
      !after.value.startsWith(`${pid} (`)
    )
      return uncertain("stat-identity-invalid");
    if (startTime !== procStartTime(after.value))
      return uncertain("pid-reused-during-check");
    const holderStatus = processStatus.unwrapOr(undefined);
    if (holderStatus === undefined)
      return uncertain("status-unreadable-or-gone");
    // A translated/nested PID cannot establish equality with a driver PID.
    const namespacePids = /^NSpid:\s+([^\n]+)/mu
      .exec(holderStatus)?.[1]
      ?.trim()
      .split(/\s+/u);
    const localPid = /^Pid:\s+(\d+)/mu.exec(holderStatus)?.[1];
    const tgid = /^Tgid:\s+(\d+)/mu.exec(holderStatus)?.[1];
    if (
      localPid !== String(pid) ||
      tgid !== String(pid) ||
      namespacePids === undefined ||
      namespacePids.length !== 1 ||
      namespacePids[0] !== String(pid)
    )
      return uncertain("pid-namespace-or-tgid-mismatch");
    if (cgroup.isErr() || cgroup.value === undefined)
      return uncertain("cgroup-unreadable-or-gone");
    const cgroupText = cgroup.unwrapOr(undefined);
    const scope = cgroupText?.match(
      /(?:^|\/)(agent-resource-[^/\n]+\.scope)(?:$|\n)/mu,
    )?.[1];
    const zombie =
      processStatus.isOk() && /^State:\s+Z/mu.test(processStatus.value ?? "");
    if (scope === undefined)
      return `GPU holder ownership unverified pid=${pid}${zombie ? " state=ZOMBIE" : ""} local_scope=outside-admitted-GPU-scope local_starttime=${startTime} sampled_namespace=unknown; ${provenance}; evidence=${evidence}`;
    if (!admittedScopes.has(scope))
      return `GPU holder admission receipt unavailable pid=${pid}${zombie ? " state=ZOMBIE" : ""}; ${provenance}; evidence=${join(base, "environ")}`;
    return undefined;
  }
  const admittedBytes = [...scopes.entries()]
    .filter(
      ([reservationId]) =>
        reservationId !== options.currentScope &&
        reservationId !== options.currentReservationId,
    )
    .reduce((sum, [, bytes]) => sum + bytes, 0);
  const ceiling =
    device.totalMiB * 1024 ** 2 - safetyMiB * 1024 ** 2 - cccBytes;
  const refusal = `GPU VRAM budget exceeded gpu=${deviceRequest.gpu_id} requested=${deviceRequest.vram_peak_bytes} admitted=${admittedBytes} total=${device.totalMiB * 1024 ** 2} safety_margin=${safetyMiB}MiB ccc_partition=${cccBytes}; evidence=${gpuStatePath()}`;
  if (deviceRequest.vram_peak_bytes + admittedBytes <= ceiling)
    return undefined;
  const waitSeconds = options.admissionWaitS ?? 0;
  if (waitSeconds === 0 || deviceRequest.vram_peak_bytes > ceiling)
    return refusal;
  const startedAt = now();
  const deadline = startedAt + waitSeconds * 1000;
  let lastRefusal = refusal;
  while (now() < deadline) {
    await sleep(Math.min(250, deadline - now()));
    const recheck = await gpuAdmissionRefusal(deviceRequest, safetyMiB, {
      ...options,
      admissionWaitS: 0,
    });
    if (recheck === undefined) return undefined;
    if (!recheck.startsWith("GPU VRAM budget exceeded")) return recheck;
    lastRefusal = recheck;
  }
  const waitedSeconds = Math.max(0, (now() - startedAt) / 1000);
  return `${lastRefusal}; waited=${waitedSeconds.toFixed(3)}s`;
}
function lock(path: string, wait: number, conflict: number, command: string[]) {
  return [
    "flock",
    "-F",
    "-E",
    String(conflict),
    "-w",
    String(wait),
    path,
    ...command,
  ];
}
async function cpuIds(count: number) {
  const contents = await readFile("/proc/self/status", "utf8");
  const list = contents.match(/^Cpus_allowed_list:\s*(.+)$/mu)?.[1];
  const ids = (list ?? "").split(",").flatMap((part) => {
    const [first, last] = part.split("-").map(Number);
    return Array.from(
      { length: (last ?? first ?? 0) - (first ?? 0) + 1 },
      (_, n) => (first ?? 0) + n,
    );
  });
  return ids.slice(0, count);
}
export function buildSystemdLaunch(
  manifest: ResourceManifest,
  scope: string,
  command: string[],
  memoryHighFraction: number,
) {
  const memoryHighBytes = Math.floor(
    manifest.host_ram_peak_bytes * memoryHighFraction,
  );
  const tasks = Math.min(
    65535,
    Math.max(32, manifest.processes * (manifest.cpu_threads + 16)),
  );
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--collect",
    `--unit=${scope}`,
    "-p",
    `MemoryMax=${manifest.host_ram_peak_bytes}`,
    "-p",
    `MemoryHigh=${memoryHighBytes}`,
    "-p",
    "MemorySwapMax=0",
    "-p",
    `CPUQuota=${manifest.cpu_threads * 100}%`,
    "-p",
    `TasksMax=${tasks}`,
    "-p",
    `RuntimeMaxSec=${manifest.walltime_seconds}`,
    "-p",
    "OOMPolicy=kill",
    "-p",
    `TimeoutStopSec=${manifest.cleanup.grace_seconds}`,
    "--",
    ...command,
  ];
}
// Keep slot-owning flock processes in a systemd-owned scope, outside the caller's
// service cgroup. If that caller is stopped, the holder remains until its nested
// job scope and every descendant have ended.
export function buildLockHolderLaunch(unit: string, command: string[]) {
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--collect",
    `--unit=${unit}`,
    "--",
    ...command,
  ];
}
async function stopScope(
  scope: string,
): Promise<Result<undefined, ScopeCleanupFailed>> {
  const stopped = await output(["systemctl", "--user", "stop", scope], 45000);
  if (stopped.code === 0 || /not loaded|not found/iu.test(stopped.stderr))
    return Result.ok(undefined);
  return Result.err(
    new ScopeCleanupFailed({
      scope,
      message: `scope cleanup failed for ${scope}: ${stopped.stderr.trim()}`,
    }),
  );
}
async function runDecision(
  manifest: ResourceManifest,
  command: string[],
  options: ExecuteOptions,
  checkOnly: boolean,
): Promise<Result<ExecutionResult, RunError>> {
  const report = options.report ?? reportLine;
  if (!checkOnly && command.length === 0)
    return Result.err(
      new RequestRefused({ message: "a command is required after --" }),
    );
  if (
    process.platform !== "linux" ||
    ["flock", "systemd-run", "systemctl"].some((bin) => Bun.which(bin) === null)
  )
    return Result.ok(
      failure(69, "Linux flock and user systemd are required", report),
    );
  if (process.env["AGENT_RESOURCE_ADMISSION_RECEIPT"] !== undefined)
    return Result.ok(
      failure(
        69,
        "nested reservation refused: AGENT_RESOURCE_ADMISSION_RECEIPT is inherited",
        report,
      ),
    );
  const recovery = await waitForRecoveryVerdict(
    options.recoveryWaitSeconds ?? Math.min(manifest.walltime_seconds, 1800),
  );
  if (recovery.kind === "cancelled") {
    report(recovery.message);
    return Result.ok({
      ok: false,
      exitCode: recovery.signal === "SIGTERM" ? 143 : 130,
      reason: "cancelled",
    });
  }
  if (recovery.kind === "refuse")
    return Result.ok(failure(70, recovery.message, report));
  report(recovery.message);
  const config = await policy();
  if (config.isErr()) return Result.err(config.error);
  // Scope-entry rechecks immediately before launch; check-only has no scope entry.
  if (manifest.device.kind === "gpu" && checkOnly) {
    const refusal = await gpuAdmissionRefusal(
      manifest.device,
      config.value.gpu_safety_mib,
      { admissionWaitS: manifest.admission_wait_s ?? 0 },
    );
    if (refusal !== undefined) return Result.ok(failure(69, refusal, report));
  }
  const manager = await output([
    "systemctl",
    "--user",
    "show",
    "--property=Version",
    "--value",
  ]);
  if (manager.code !== 0)
    return Result.ok(
      failure(69, `user systemd unavailable: ${manager.stderr.trim()}`, report),
    );
  const ids = await cpuIds(manifest.cpu_threads);
  if (ids.length !== manifest.cpu_threads)
    return Result.ok(
      failure(69, "requested CPU count exceeds allowed CPUs", report),
    );
  const runtime = runtimeDirectory();
  if (runtime.isErr()) return Result.err(runtime.error);
  const root = runtime.value;
  const slots = join(root, "slots");
  await mkdir(slots, { recursive: true, mode: 0o700 });
  let outputLock: string | undefined;
  if (manifest.output_lock !== undefined) {
    const outputLocks = join(root, "output-locks");
    await mkdir(outputLocks, { recursive: true, mode: 0o700 });
    outputLock = join(outputLocks, manifest.output_lock);
    const available = await output(lock(outputLock, 0, 69, ["true"]));
    if (available.code !== 0)
      return Result.ok(
        failure(69, `output_lock=${manifest.output_lock} already held`, report),
      );
  }
  if (checkOnly) {
    report(`ADMIT job=${manifest.job_id} check-only`);
    const record = currentDecision();
    if (record !== undefined) record.reason = "check-only";
    return Result.ok({ ok: true, exitCode: 0 });
  }
  const reservationId = randomUUID();
  const scope = `agent-resource-${reservationId}.scope`;
  const decision = currentDecision();
  if (decision !== undefined) {
    decision.systemd_unit = scope;
    decision.stage = "scope-entry";
    decision.reason = "scope-entry";
  }
  const source = options.manifestSource ?? {
    path: "<in-memory>",
    sha256: digest(JSON.stringify(manifest)),
  };
  const admissionId = randomUUID();
  const receipt = JSON.stringify({
    schema: 1,
    admission_id: admissionId,
    manifest_path: source.path,
    manifest_sha256: source.sha256,
    job_id: manifest.job_id,
    reservation_id: reservationId,
    scope_unit: scope,
    controller_pid: process.pid,
    cpu_ids: ids,
    host_ram_peak_bytes: manifest.host_ram_peak_bytes,
    memory_high_bytes: Math.floor(
      manifest.host_ram_peak_bytes * config.value.memory_high_fraction,
    ),
    gpu_safety_mib: config.value.gpu_safety_mib,
    admission_wait_s: manifest.admission_wait_s ?? 0,
    scratch_bytes: manifest.scratch_bytes,
    device: manifest.device,
    started_at: Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
  });
  const threads = String(manifest.cpu_threads);
  const env = {
    ...process.env,
    AGENT_RESOURCE_DECISION_ID: currentDecision()?.decision_id,
    AGENT_RESOURCE_ADMISSION_ID: admissionId,
    AGENT_RESOURCE_JOB_ID: manifest.job_id,
    AGENT_RESOURCE_ENFORCEMENT: "cgroup",
    AGENT_RESOURCE_CPU_IDS: ids.join(","),
    AGENT_RESOURCE_MAX_PROCESSES: String(manifest.processes),
    AGENT_RESOURCE_HOST_RAM_BYTES: String(manifest.host_ram_peak_bytes),
    AGENT_RESOURCE_SCRATCH_BYTES: String(manifest.scratch_bytes),
    AGENT_RESOURCE_MANIFEST_PATH: source.path,
    AGENT_RESOURCE_MANIFEST_SHA256: source.sha256,
    AGENT_RESOURCE_RESERVATION_ID: reservationId,
    AGENT_RESOURCE_ADMISSION_RECEIPT: receipt,
    AGENT_RESOURCE_ADMISSION_RECEIPT_SHA256: digest(receipt),
    JULIA_NUM_THREADS: threads,
    OMP_NUM_THREADS: threads,
    OPENBLAS_NUM_THREADS: threads,
    MKL_NUM_THREADS: threads,
    NUMEXPR_NUM_THREADS: threads,
    RAYON_NUM_THREADS: threads,
    POLARS_MAX_THREADS: threads,
    CUDA_VISIBLE_DEVICES:
      manifest.device.kind === "gpu" ? String(manifest.device.gpu_id) : "",
    AGENT_RESOURCE_VRAM_BYTES:
      manifest.device.kind === "gpu"
        ? String(manifest.device.vram_peak_bytes)
        : undefined,
    JULIA_CUDA_HARD_MEMORY_LIMIT:
      manifest.device.kind === "gpu"
        ? String(manifest.device.vram_peak_bytes)
        : undefined,
    JULIA_CUDA_SOFT_MEMORY_LIMIT:
      manifest.device.kind === "gpu"
        ? String(Math.floor(manifest.device.vram_peak_bytes * 0.9))
        : undefined,
    AGENT_RESOURCE_SCOPE_COMMAND: JSON.stringify(command),
  };
  const launch = buildSystemdLaunch(
    manifest,
    scope,
    [process.execPath, join(import.meta.dir, "scope-entry.ts")],
    config.value.memory_high_fraction,
  );
  const scopedEnv = {
    ...env,
    AGENT_RESOURCE_SCOPE_LAUNCH: JSON.stringify({ argv: launch, scope }),
  };
  let argv = [process.execPath, join(import.meta.dir, "scope-controller.ts")];
  if (outputLock !== undefined) argv = lock(outputLock, 0, 69, argv);
  if (manifest.device.kind === "gpu") {
    argv = buildLockHolderLaunch(
      `agent-resource-holder-${randomUUID()}.scope`,
      argv,
    );
  }
  // bounded: each flock has -w; systemd owns RuntimeMaxSec and descendant cleanup.
  const child = Bun.spawn(argv, {
    cwd: options.cwd ?? process.cwd(),
    env: scopedEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  let interrupted: ReturnType<typeof stopScope> | undefined;
  const interrupt = () => {
    interrupted ??= stopScope(scope);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const completed = await Result.tryPromise({
    try: () => child.exited,
    catch: (cause) => new LaunchWaitFailed({ message: errorMessage(cause) }),
  });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  const interruptedResult = await interrupted;
  const stopped = await stopScope(scope);
  const record = currentDecision();
  const evidence =
    record === undefined ? undefined : await readDecision(record.decision_id);
  if (record !== undefined && evidence !== undefined) {
    record.systemd_unit = evidence.systemd_unit ?? record.systemd_unit;
    record.invocation_id = evidence.invocation_id;
    record.stage = evidence.stage;
    record.launched = evidence.launched;
    record.reason = evidence.reason;
    record.final_status = evidence.final_status;
  }
  if (interruptedResult?.isErr() === true)
    return Result.err(interruptedResult.error);
  if (stopped.isErr()) return Result.err(stopped.error);
  if (completed.isErr()) return Result.err(completed.error);
  const code = completed.value;
  if (code === 75 && record?.launched !== true)
    report(`HOLD job=${manifest.job_id} admission lock wait expired code=75`);
  if (code === 69 && record?.launched !== true && evidence === undefined)
    report(`DENY job=${manifest.job_id} reservation not granted code=69`);
  if (record !== undefined && evidence === undefined) {
    record.stage = "scope-entry";
    record.reason =
      code === 75 ? "admission-lock-timeout" : "reservation-not-granted";
  }
  if (record !== undefined && record.launched) {
    record.stage = "command";
    if (code === 69) record.reason = "command-exit-69";
    else if (code === 75) record.reason = "command-exit-75";
    else if (code === 0) record.reason = "command-exit-0";
    else record.reason = "command-exit";
  }
  if (record !== undefined) record.final_status = code;
  report(`RELEASE job=${manifest.job_id} code=${code}`);
  if (code === 0) report(`PASS job=${manifest.job_id} code=0`);
  return Result.ok({
    ok: code === 0,
    exitCode: code,
    ...(code === 0 ? {} : { reason: "command-exit" }),
  });
}
async function run(
  manifest: ResourceManifest,
  command: string[],
  options: ExecuteOptions,
  checkOnly: boolean,
): Promise<Result<ExecutionResult, RunError>> {
  const record = new DecisionRecord();
  return withDecision(record, async () => {
    const result = (
      await Result.tryPromise({
        try: () => runDecision(manifest, command, options, checkOnly),
        catch: (cause) => new JobAborted({ message: errorMessage(cause) }),
      })
    ).andThen((value) => value);
    let finalStatus = 70;
    if (result.isOk()) finalStatus = result.value.exitCode;
    else if (result.error._tag === "RequestRefused") finalStatus = 2;
    if (result.isErr()) {
      record.reason = record.launched ? "cleanup-uncertain" : "admission-error";
      if (record.launched) record.stage = "cleanup";
      record.final_status = finalStatus;
    }
    await saveDecision(record.snapshot(finalStatus));
    return result;
  });
}
export async function executeJob(
  manifest: ResourceManifest,
  command: string[],
  options: ExecuteOptions = {},
) {
  // Its caller is another program, which reads the refusal by its tag.
  return (
    await Result.tryPromise({
      try: () => run(manifest, command, options, false),
      catch: (cause) => new JobAborted({ message: errorMessage(cause) }),
    })
  ).andThen((result) => result);
}
async function status(): Promise<
  Result<undefined, RuntimeDirUnavailable | StatusUnavailable>
> {
  const runtime = runtimeDirectory();
  if (runtime.isErr()) return Result.err(runtime.error);
  const slots = join(runtime.value, "slots");
  const names = await Result.tryPromise({
    try: () => readdir(slots),
    catch: fileFailure(slots),
  });
  // A file where the slot folder was meant reads as absent (ENOTDIR), so the entry itself is asked too.
  if (
    names.isErr() &&
    (names.error._tag !== "FileAbsent" || (await entryExists(slots)))
  )
    return Result.err(new StatusUnavailable({ message: names.error.message }));
  const locks = await output([
    "lslocks",
    "--json",
    "--notruncate",
    "--output",
    "PID,COMMAND,PATH",
  ]);
  if (locks.code !== 0)
    return Result.err(new StatusUnavailable({ message: locks.stderr }));
  reportLine(`SLOTS directory=${slots} files=${names.unwrapOr([]).join(",")}`);
  const parsed = jsonOf(
    z.object({
      locks: z.array(
        z.object({
          pid: z.number(),
          command: z.string(),
          path: z.string().nullable(),
        }),
      ),
    }),
  ).safeParse(locks.stdout.trim() === "" ? '{"locks":[]}' : locks.stdout);
  if (!parsed.success)
    return Result.err(
      new StatusUnavailable({ message: "invalid lslocks output" }),
    );
  reportLine(
    JSON.stringify(
      parsed.data.locks.filter(
        (row) => row.path?.startsWith(slots + "/") === true,
      ),
    ),
  );
  reportLine(
    `GPU_OWNER evidence=${gpuStatePath()} state=${JSON.stringify((await readGpuState()) ?? null)}`,
  );
  return Result.ok(undefined);
}
async function main() {
  const parsed = cli({
    name: "agent-resource-run",
    version: pkg.version,
    strictFlags: true,

    parameters: ["[command...]"],
    commands: [statusCommand],
    flags: {
      manifest: { type: String },
      jobId: { type: String },
      slot: { type: String },
      checkOnly: { type: Boolean, default: false },
      recoveryWaitSeconds: {
        type: Number,
        description:
          "Maximum seconds to wait for a fresh recovery OK (default: min walltime, 1800)",
      },
    },
  });
  if (parsed.command === "status") {
    if (statusHasOperands(parsed))
      return Result.err(
        new RequestRefused({
          message: "status does not accept arguments or admission flags",
        }),
      );
    return (await status()).map(() => 0);
  }
  if (parsed.flags.manifest === undefined || parsed.flags.manifest === "")
    return Result.err(
      new RequestRefused({ message: "--manifest is required" }),
    );
  if (parsed.flags.slot !== undefined && parsed.flags.slot !== "julia-compile")
    return Result.err(
      new RequestRefused({ message: '--slot must be "julia-compile"' }),
    );
  const wait = z
    .number()
    .int()
    .min(0)
    .max(86400)
    .optional()
    .safeParse(parsed.flags.recoveryWaitSeconds);
  if (!wait.success)
    return Result.err(
      new RequestRefused({
        message: "--recovery-wait-seconds must be an integer from 0 to 86400",
      }),
    );
  const path = resolve(parsed.flags.manifest);
  const read = await Result.tryPromise({
    try: () => readFile(path),
    catch: fileFailure(path),
  });
  if (read.isErr())
    return Result.err(
      new RequestRefused({ message: `cannot read manifest '${path}'` }),
    );
  const bytes = read.value;
  const decoded = jsonOf(manifestSchema).safeParse(bytes.toString());
  if (!decoded.success)
    return Result.err(
      new RequestRefused({
        message: `invalid manifest ${path}: ${decoded.error.message}`,
      }),
    );
  const override = jobId.safeParse(parsed.flags.jobId ?? decoded.data.job_id);
  if (!override.success)
    return Result.err(
      new RequestRefused({
        message:
          "--job-id must be a filesystem-safe id of at most 80 characters",
      }),
    );
  if (parsed.flags.checkOnly && parsed._.length > 0)
    return Result.err(
      new RequestRefused({ message: "--check-only does not accept a command" }),
    );
  const manifest = { ...decoded.data, job_id: override.data };
  return (
    await run(
      manifest,
      parsed._.map(String),
      {
        manifestSource: manifestSourceFromBytes(path, bytes),
        ...(wait.data === undefined ? {} : { recoveryWaitSeconds: wait.data }),
      },
      parsed.flags.checkOnly,
    )
  ).map((result) => result.exitCode);
}
// Not `entry`: 70 tells the launcher that the job was refused or broke, 2 that the call was wrong.
if (import.meta.main) {
  const result = // 70 or 2, below.
    (
      await Result.tryPromise({
        try: main,
        catch: (cause) => new JobAborted({ message: errorMessage(cause) }),
      })
    ).andThen((value) => value);
  // exitCode, not process.exit: exit would cut stdout past the pipe buffer.
  result.match({
    ok: (code) => {
      process.exitCode = code;
    },
    err: (error) => {
      const usage = error._tag === "RequestRefused";
      consola.error(`${usage ? "USAGE" : "ERROR"}: ${error.message}\n`);
      process.exitCode = usage ? 2 : 70;
    },
  });
}
