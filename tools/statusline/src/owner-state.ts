// The sampler is the only writer. A render reads one small snapshot, never refreshes it.
import { peek } from "@dotfiles/shared/src/peek.ts";
import { dirname, join, resolve } from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { Result } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "#src/zod.ts";
import {
  decodeError,
  ErrorWireSchema,
  missing,
  ReadErrorSchema,
  unparsable,
  stale,
  wireError,
} from "#src/errors.ts";
import { MemReadingSchema } from "#src/host-model.ts";
import { RecoverHealthSchema } from "#src/recover-health.ts";
import type { Sources } from "#src/build-dataframe.ts";
import { Rows } from "#src/agx-job-runs.ts";
import {
  AgentSessionSchema,
  sessionProcessMatches,
} from "#src/session-discovery.ts";

export const ownerStatePath = (env: NodeJS.ProcessEnv = process.env) =>
  env["STATUSLINE_OWNER_STATE"] ??
  join(join(env["HOME"] ?? "", ".local/state"), "statusline", "owner.json");
/** A field is collected again when its value is this old; the others every run. */
export const COLLECT_EVERY_MS = {
  liveAgxJobs: 30_000,
  agxStatus: 120_000,
  changes: 120_000,
  jevUsage: 300_000,
  dispatchWarning: 300_000,
};
export const OwnerFieldSchema = z.object({
  at: z.number(),
  value: z.unknown(),
  error: ErrorWireSchema.optional(),
});
export const OwnerStateSchema = z.object({
  schema: z.literal(1),
  fields: z.record(z.string(), OwnerFieldSchema),
});
export type OwnerState = z.output<typeof OwnerStateSchema>;
const ResultWireSchema = z.record(z.string(), z.unknown());
export const resultSchema = <T extends z.ZodType>(value: T) =>
  ResultWireSchema.transform((wire, context) => {
    if (Object.hasOwn(wire, "error")) {
      const failure = ReadErrorSchema.safeParse(wire["error"]);
      if (failure.success) return Result.err(failure.data);
      context.addIssue({ code: "custom", message: "invalid owner error" });
      return z.NEVER;
    }
    const parsed = value.safeParse(
      wire["value"] === null ? undefined : wire["value"],
    );
    if (!parsed.success) {
      context.addIssue({ code: "custom", message: "invalid owner value" });
      return z.NEVER;
    }
    return Result.ok(parsed.data);
  });
const DiskSchema = z.union([
  z.object({ kind: z.literal("miss"), label: z.string(), why: z.string() }),
  z
    .object({
      kind: z.literal("reading"),
      label: z.string(),
      usedG: z.number(),
      totalG: z.number().optional(),
      freeG: z.number().optional(),
      path: z.string().optional(),
      rateGibPerMin: z.number().optional(),
      rateRedMinutes: z.number().optional(),
      rateYellowMinutes: z.number().optional(),
    })
    .transform(({ path, ...v }) => ({
      ...v,
      totalG: v.totalG,
      freeG: v.freeG,
      ...(path === undefined ? {} : { path }),
    })),
]);
const TmpSchema = z.union([
  z.object({ kind: z.literal("miss"), label: z.string(), why: z.string() }),
  z
    .object({
      kind: z.literal("reading"),
      label: z.string(),
      freeG: z.number(),
      totalG: z.number(),
      inodeUsedPct: z.number().optional(),
      // The gate's [tmp] lines travel with the reading; dropping them here greyed every /tmp row.
      policy: z
        .object({ inode_warn_pct: z.number(), inode_deny_pct: z.number() })
        .optional(),
    })
    .transform(({ policy, ...v }) =>
      policy === undefined
        ? { ...v, inodeUsedPct: v.inodeUsedPct }
        : { ...v, inodeUsedPct: v.inodeUsedPct, policy },
    ),
]);
const IdentitySchema = z.lazy(() =>
  z
    .object({
      email: z.string().optional(),
      accountWhy: z.string().optional(),
      rlModel: z.array(
        z
          .object({
            name: z.string(),
            pct: z.number(),
            resetEpoch: z.number().optional(),
          })
          .transform((v) => ({ ...v, resetEpoch: v.resetEpoch })),
      ),
      modelCapsWhy: z.string().optional(),
      wfOn: z.boolean(),
      workflowWhy: z.string().optional(),
    })
    .transform((v) => ({
      ...v,
      email: v.email,
      accountWhy: v.accountWhy,
      modelCapsWhy: v.modelCapsWhy,
    })),
);
export const RepoSchema = z
  .object({
    branch: z.string().optional(),
    branchWhy: z.string().optional(),
    workspace: z.string().optional(),
  })
  .transform((v) => ({ ...v, branch: v.branch, branchWhy: v.branchWhy }));
const ChangesSchema = z.object({ add: z.number(), del: z.number() });
export const CodexCreditMemoSchema = z.object({
  baseline: z.object({ at: z.number(), balance: z.number() }),
  computedAt: z.number(),
});
const RateSchema = z
  .object({
    windows: z.array(
      z
        .object({
          minutes: z.number(),
          percent: z.number(),
          reset: z.number().optional(),
        })
        .transform(({ reset, ...v }) => ({
          ...v,
          ...(reset === undefined ? {} : { reset }),
        })),
    ),
    mtimeMs: z.number(),
    credits: z.string().optional(),
    creditMemo: CodexCreditMemoSchema.optional(),
    creditChange: z
      .object({ delta: z.number(), spanMs: z.number() })
      .optional(),
  })
  .transform(({ credits, creditChange, creditMemo, ...v }) => ({
    ...v,
    ...(credits === undefined ? {} : { credits }),
    ...(creditChange === undefined ? {} : { creditChange }),
    ...(creditMemo === undefined ? {} : { creditMemo }),
  }));

/** Validate the previous sampler-owned wire record before reusing its baseline. */
export function codexCreditMemoFromSnapshot(snapshot: OwnerState | undefined) {
  const parsed = resultSchema(RateSchema.optional()).safeParse(
    snapshot?.fields["codexRate"]?.value,
  );
  return parsed.success
    ? parsed.data.unwrapOr(undefined)?.creditMemo
    : undefined;
}

export async function readOwnerState(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OwnerState | undefined> {
  const path = ownerStatePath(env);
  for (const candidate of [path, `${path}.last-good`]) {
    const text = await peek(readFile(candidate, "utf8"), null);
    const parsed =
      text === null ? undefined : jsonOf(OwnerStateSchema).safeParse(text);
    if (parsed?.success !== true) continue;
    if (candidate === path) return parsed.data;
    return {
      schema: 1,
      fields: Object.fromEntries(
        Object.entries(parsed.data.fields).map(([key, field]) => [
          key,
          {
            ...field,
            error:
              field.error ??
              wireError(stale("owner snapshot", "owner snapshot unreadable")),
          },
        ]),
      ),
    };
  }
  return undefined;
}

/** The key of the deepest sampled repository holding `cwd`. */
export function repoKey(
  snapshot: OwnerState | undefined,
  prefix: "repo:" | "changes:",
  cwd: string,
): string | undefined {
  const path = resolve(cwd);
  return Object.keys(snapshot?.fields ?? {})
    .filter((key) => {
      const root = key.slice(prefix.length);
      return (
        key.startsWith(prefix) && (path === root || path.startsWith(`${root}/`))
      );
    })
    .toSorted((a, b) => b.length - a.length)[0];
}

/** Discovery is sampled once; rendering accepts only the recorded process generation. */
export async function readRenderSessions(
  cwd: string,
  pending = readOwnerState(),
) {
  const snapshot = await pending;
  const parsed = z
    .array(AgentSessionSchema)
    .safeParse(snapshot?.fields["sessions"]?.value);
  if (!parsed.success) return [];
  const canonical =
    cwd === process.cwd() ? cwd : await realpath(cwd).catch(() => cwd);
  const selected = parsed.data.filter((session) => session.cwd === canonical);
  const alive = await Promise.all(
    selected.map(async (session) =>
      (await sessionProcessMatches(session)) ? session : undefined,
    ),
  );
  return alive.filter((session) => session !== undefined);
}

/** Resolve repository membership with metadata reads only, including jj workspaces. */
export async function repositoryRoot(cwd: string): Promise<string | undefined> {
  let path = await peek(realpath(cwd), resolve(cwd));
  for (;;) {
    const jj = await peek(stat(join(path, ".jj")), null);
    const git = await peek(stat(join(path, ".git")), null);
    const validGit =
      git?.isFile() === true ||
      (git?.isDirectory() === true &&
        (await peek(stat(join(path, ".git", "HEAD")), null))?.isFile() ===
          true);
    if (jj !== null || validGit) return path;
    const parent = dirname(path);
    if (parent === path) return undefined;
    path = parent;
  }
}

const SAMPLER_UNAVAILABLE = missing("sampler", "sampler unavailable");

export function ownerSources(
  pending = readOwnerState(),
): Sources & { snapshot: Promise<OwnerState | undefined> } {
  // Per-frame memo only: watch mode reads again for every frame.
  const read = async <T extends z.ZodType>(
    key: string,
    schema: T,
  ): Promise<z.output<T> | undefined> => {
    const field = (await pending)?.fields[key];
    if (field === undefined) return undefined;
    const parsed = schema.safeParse(field.value);
    return parsed.success ? parsed.data : undefined;
  };
  return {
    snapshot: pending,
    identity: async () =>
      (await read("identity", IdentitySchema)) ?? {
        email: undefined,
        accountWhy: "sampler unavailable",
        rlModel: [],
        modelCapsWhy: "sampler unavailable",
        wfOn: false,
      },
    agentName: async (sid) =>
      (await read(`name:${sid}`, resultSchema(z.string().optional()))) ??
      Result.ok(undefined),
    rcState: async () =>
      (process.env["CLAUDE_CODE_BRIDGE_SESSION_ID"] ?? "") !== ""
        ? "on"
        : ((await read("rcState", z.enum(["on", "off", "unknown"]))) ??
          "unknown"),
    repoState: async (cwd) => {
      const key = repoKey(await pending, "repo:", cwd);
      if (key === undefined) return { branch: undefined, branchWhy: undefined };
      const changes = await read(
        `changes:${key.slice(5)}`,
        resultSchema(ChangesSchema.optional()),
      );
      const repo = (await read(key, RepoSchema)) ?? {
        branch: undefined,
        branchWhy: "repository not sampled",
      };
      return { ...repo, ...changes?.unwrapOr(undefined) };
    },
    liveAgxJobs: async () => {
      const field = (await pending)?.fields["liveAgxJobs"];
      if (field === undefined) return Result.err(SAMPLER_UNAVAILABLE);
      if (field.value === null) return void field.value;
      const age = Temporal.Now.instant().epochMilliseconds - field.at;
      if (age < 0 || age > 600_000)
        return Result.err(
          field.error === undefined
            ? stale("sampler", "sample older than 10m")
            : decodeError(field.error),
        );
      return (
        (await read("liveAgxJobs", resultSchema(Rows))) ??
        Result.err(unparsable("worker listing", "invalid worker listing"))
      );
    },
    hostLoad: async () => ({
      cpuPct:
        (await read("cpuPct", resultSchema(z.number()))) ??
        Result.err(SAMPLER_UNAVAILABLE),
      ram:
        (await read("ram", resultSchema(MemReadingSchema))) ??
        Result.err(SAMPLER_UNAVAILABLE),
      vram: await read("vram", resultSchema(MemReadingSchema)),
      tmpfs: await read(
        "tmpfs",
        resultSchema(
          z.object({ availableBytes: z.number(), freeInodes: z.number() }),
        ),
      ),
      tmp: await read("tmp", z.array(TmpSchema)),
    }),
    storage: async () =>
      (await read("storage", resultSchema(z.array(DiskSchema)))) ??
      Result.err(SAMPLER_UNAVAILABLE),
    codexRate: async () =>
      (await read("codexRate", resultSchema(RateSchema.optional()))) ??
      Result.ok(undefined),
    jevUsage: async () =>
      (await read(
        "jevUsage",
        resultSchema(
          z
            .object({
              costUsd: z.number().optional(),
              partial: z.boolean().optional(),
              capturedMs: z.number().optional(),
            })
            .transform((v) => ({
              costUsd: v.costUsd,
              partial: v.partial,
              capturedMs: v.capturedMs,
            }))
            .optional(),
        ),
      )) ?? Result.ok(undefined),
    recoverHealth: async () =>
      (await read(
        "recoverHealth",
        resultSchema(RecoverHealthSchema.optional()),
      )) ?? Result.err(SAMPLER_UNAVAILABLE),
    dispatchWarning: async () => {
      const error = (await pending)?.fields["dispatchWarning"]?.error;
      if (error !== undefined) return Result.err(decodeError(error));
      return (
        (await read("dispatchWarning", resultSchema(z.string().optional()))) ??
        Result.ok(undefined)
      );
    },
    routes: () => Promise.resolve(undefined), // The builder adapts agx data from this owner cache.
    herdrReport: () => Promise.resolve(),
  };
}
