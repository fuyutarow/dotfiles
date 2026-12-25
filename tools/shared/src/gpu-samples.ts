// Read-only GPU state API. Only gpu-sampler.ts may execute the driver tool.
import { isWithin } from "#src/clock.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result, TaggedError } from "#src/result.ts";
import { jsonOf, z } from "#src/zod.ts";
import { fileFailure } from "#src/files.ts";

/** There is no GPU reading to show or decide on. */
export class GpuUnread extends TaggedError("GpuUnread")<{
  message: string;
}> {}

const refuse = (message: string) => Result.err(new GpuUnread({ message }));
export const RETAIN_MS = 2 * 60 * 60_000;
const SAMPLES_MAX = 721;
export const BYTES_MAX = 1024 * 1024;
const Pct = z.number().min(0).max(100);
const Memory = z
  .object({
    memUsedGiB: z.number().nonnegative(),
    memTotalGiB: z.number().positive(),
  })
  .refine((m) => m.memUsedGiB <= m.memTotalGiB);
export const GpuSampleSchema = Memory.extend({
  ts: z.number().int().nonnegative(),
  utilPct: Pct,
  nextTs: z.number().int().nonnegative(),
}).refine((s) => s.nextTs >= s.ts + 60_000);
export type GpuSample = z.output<typeof GpuSampleSchema>;
export const GpuReadingSchema = Memory.extend({
  nowPct: Pct,
});
export type GpuReading = z.output<typeof GpuReadingSchema>;

export const GPU_INTERVAL_MS = 60_000;
export const GPU_FRESH_MS = 120_000;
export function gpuStatePath(): string {
  return join(
    process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local/state"),
    "gpu-owner.json",
  );
}
export function gpuEstimate(
  samples: GpuSample[],
  now: number,
): GpuReading | "unknown" {
  const retained = samples.filter((s) => isWithin(s.ts, now, RETAIN_MS));
  const last = retained.at(-1);
  if (last === undefined) return "unknown";
  const parsed = GpuReadingSchema.safeParse({
    nowPct: last.utilPct,
    memUsedGiB: last.memUsedGiB,
    memTotalGiB: last.memTotalGiB,
  });
  return parsed.success ? parsed.data : "unknown";
}

export const GpuDeviceSchema = z
  .object({
    id: z.number().int().nonnegative(),
    totalMiB: z.number().positive(),
    usedMiB: z.number().nonnegative(),
    utilPct: Pct,
    powerWatts: z.number().nonnegative().optional(),
  })
  .refine((d) => d.usedMiB <= d.totalMiB);
export const GpuProcessSchema = z.object({
  pid: z.number().int().positive(),
  usedMiB: z.number().nonnegative().nullable(),
});
// Local proc evidence never establishes the driver's PID namespace.
export const GpuIdentityReadSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("read"), value: z.string().max(4096) }),
  z.object({
    status: z.enum(["missing", "permission", "error", "limit", "unsupported"]),
  }),
]);
const LocalIdentitySchema = z.object({
  pid: z.number().int().positive(),
  tgid: z.number().int().positive(),
  nspid: z.array(z.number().int().positive()).max(32),
  starttime: z.string().regex(/^\d+$/u),
});
export const GpuLocalObservationSchema = z.object({
  rawDriverPid: z.number().int().positive(),
  captureStartedAt: z.number().int().nonnegative(),
  captureFinishedAt: z.number().int().nonnegative(),
  status: z.enum([
    "read",
    "missing-before",
    "missing-after",
    "permission",
    "reuse",
    "error",
    "limit",
    "unsupported",
  ]),
  before: GpuIdentityReadSchema,
  after: GpuIdentityReadSchema,
  processStatus: GpuIdentityReadSchema,
  namespace: GpuIdentityReadSchema,
  local: LocalIdentitySchema.optional(),
});
export const GpuProcessIdentitySchema = z.object({
  version: z.literal(1),
  sampleAt: z.number().int().nonnegative(),
  captureStartedAt: z.number().int().nonnegative(),
  captureFinishedAt: z.number().int().nonnegative(),
  driverBinding: z.literal("unknown"),
  bootId: GpuIdentityReadSchema,
  collector: GpuLocalObservationSchema,
  processes: z.array(GpuLocalObservationSchema).max(64),
  omittedProcesses: z.number().int().nonnegative(),
});
export const GpuStateSchema = z.object({
  schema: z.literal(1),
  attemptAt: z.number().int().nonnegative(),
  sampledAt: z.number().int().nonnegative().optional(),
  lastProbeAt: z.number().int().nonnegative().optional(),
  paused: z.literal(true).optional(),
  holder: z
    .object({
      slot: z.string().regex(/^gpu\.\d+\.\d+$/u),
      pid: z.number().int().positive(),
    })
    .optional(),
  unresponsiveSince: z.number().int().nonnegative().optional(),
  na: z.literal(true).optional(),
  stallEvidence: z.string().optional(),
  consecutiveProbeMisses: z.number().int().nonnegative().optional(),
  why: z.string().optional(),
  devices: z.array(GpuDeviceSchema).max(256),
  processes: z.array(GpuProcessSchema).max(65536),
  processIdentity: GpuProcessIdentitySchema.optional(),
  samples: z.array(GpuSampleSchema).max(SAMPLES_MAX),
});
export type GpuState = z.output<typeof GpuStateSchema>;
export async function readGpuState(
  path = gpuStatePath(),
): Promise<GpuState | undefined> {
  const state = await Result.tryPromise({
    try: async () => {
      const file = Bun.file(path);
      const text = file.size > BYTES_MAX ? "" : await file.text();
      const parsed = jsonOf(GpuStateSchema).safeParse(text);
      return parsed.success ? parsed.data : undefined;
    },
    catch: fileFailure(path),
  });
  // Unusable reads as absent here: both are "sampler state unavailable", which no gate passes.
  return state.unwrapOr(undefined);
}
export function gpuStateFailure(
  state: GpuState | undefined,
  now = Temporal.Now.instant().epochMilliseconds,
  ageMsMax = GPU_FRESH_MS,
): string | undefined {
  if (state === undefined) return "stale (GPU sampler state unavailable)";
  if (state.unresponsiveSince !== undefined)
    return `GPU stall recorded since ${Temporal.Instant.fromEpochMilliseconds(state.unresponsiveSince).toString()} (${state.stallEvidence ?? "evidence unavailable"})`;
  if (state.sampledAt === undefined)
    return state.why ?? "stale (no GPU sample)";
  if (!isWithin(state.sampledAt, now, ageMsMax))
    return "stale (GPU sample expired)";
  if (state.paused === true) return undefined;
  return state.why;
}
export type GpuRead = Result<GpuReading, GpuUnread>;
export function gpuReadFromState(
  state: GpuState | undefined,
  now = Temporal.Now.instant().epochMilliseconds,
): GpuRead {
  const why = gpuStateFailure(state, now);
  if (why !== undefined) return refuse(why);
  const value = gpuEstimate(state?.samples ?? [], now);
  return value === "unknown"
    ? refuse("stale (no GPU sample)")
    : Result.ok(value);
}
