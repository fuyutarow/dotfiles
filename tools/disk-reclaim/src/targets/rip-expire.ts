import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import {
  ripBurial,
  ripBurialTime,
  ripCtimeEstimate,
  ripRecords,
  UNKNOWN_RIP_BURIAL,
  RIP_GRAVEYARD_MAX_BYTES,
  ripGraveyardRoot,
  discoverRipGraveyards,
  inspectRipGraveyard,
} from "#src/lib/graveyards.ts";
import type { RipBurial } from "#src/lib/graveyards.ts";
import { removeTree } from "#src/lib/remove-tree.ts";
import { loadGraveyardAgePolicy } from "#src/graveyard-age.ts";
import type { Candidate, Config } from "#src/model.ts";
import type { Context, Target } from "#src/targets/index.ts";

type AvailableBytesProbe = (path: string) => number | Promise<number>;

export const RIP_EXPIRY_BUDGET_MS = 120_000;
const capacityReason = "oldest-first capacity expiry";

function burialHoldReason(found: RipBurial | undefined): string {
  if (found === undefined) return UNKNOWN_RIP_BURIAL;
  if (found.estimated) return "undo window: estimated burial is too recent";
  return "undo window: recorded burial is too recent";
}
type Payload = {
  candidate: Candidate;
  time: number | undefined;
  hold: "undo" | "unknown" | undefined;
  selected: boolean;
  logical: number;
  pending: { path: string; counted: boolean }[];
  identity: string;
};
type Expiry = {
  root: string;
  payloads: Payload[];
  overhead: number;
  knownBytes: number;
  deadline: number;
  signal: AbortSignal;
  expired: number;
  freed: number;
  now: number;
  undoMs: number;
  ageMs: number;
  completedPayloads: number;
  yielded: boolean;
};
type Options = {
  config?: Pick<
    Config,
    | "graveyard_min_age_hours"
    | "graveyard_pressure_undo_minutes"
    | "scratch_roots"
  >;
  context?: Context;
  only?: string | undefined;
  now?: number;
  availableBytes?: AvailableBytesProbe;
  policyPath?: string;
};
const identity = (stat: Awaited<ReturnType<typeof lstat>>): string =>
  `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
};

export async function safeScope(
  root: string,
  only: string | undefined,
): Promise<boolean> {
  if (only === undefined || resolve(only) === root) return true;
  if (!inside(root, resolve(only))) return false;
  let parent = dirname(resolve(only));
  while (inside(root, parent)) {
    const path = parent;
    const inspected = await Result.tryPromise({
      try: () => lstat(path),
      catch: fileFailure(path),
    });
    // A parent that cannot be inspected puts nothing in scope, so nothing is expired.
    if (inspected.isErr() || inspected.value.isSymbolicLink()) return false;
    parent = dirname(parent);
  }
  return true;
}

async function expandContainer(path: string, pending: string[]): Promise<void> {
  for (const name of await readdir(path)) pending.push(join(path, name));
}

/** No payload recursion: split rip's mirrored parents using the restore record. */
export async function enumerateRipPayloads(
  root: string,
  only: string | undefined,
  now: number,
  minimumAgeMs: number,
  undoMs: number,
  check: () => void = () => {},
): Promise<Pick<Expiry, "payloads" | "overhead">> {
  if (!(await safeScope(root, only))) return { payloads: [], overhead: 0 };
  const rootStat = await Result.tryPromise({
    try: () => lstat(root),
    catch: fileFailure(root),
  });
  // A graveyard that cannot be inspected yields no payload, so nothing is expired.
  if (
    rootStat.isErr() ||
    !rootStat.value.isDirectory() ||
    rootStat.value.isSymbolicLink()
  )
    return { payloads: [], overhead: 0 };
  const records = ripRecords(root);
  const containers = new Set<string>();
  const times = new Map<string, number>();
  for (const record of records) {
    check();
    const destination = resolve(record.destination);
    if (!inside(root, destination)) continue;
    times.set(destination, Math.max(times.get(destination) ?? 0, record.time));
    let parent = dirname(destination);
    while (inside(root, parent)) {
      containers.add(parent);
      times.set(parent, Math.max(times.get(parent) ?? 0, record.time));
      parent = dirname(parent);
    }
  }
  const payloads: Payload[] = [];
  let overhead = 0;
  const pending = [root];
  while (pending.length > 0) {
    check();
    const path = pending.pop();
    if (path === undefined) break;
    const stat = await lstat(path);
    const directory = stat.isDirectory() && !stat.isSymbolicLink();
    if (path === root && !directory) continue;
    if (path === root || (containers.has(path) && directory)) {
      overhead += stat.size;
      await expandContainer(path, pending);
      continue;
    }
    // Metadata is retained even when all payloads expire: rip may append to it.
    const metadata = path === join(root, ".record");
    const scoped =
      only === undefined ||
      resolve(only) === root ||
      path === resolve(only) ||
      inside(resolve(only), path);
    const recorded = times.get(path);
    const estimate =
      recorded === undefined && !metadata
        ? await ripCtimeEstimate(root, path)
        : undefined;
    const time = recorded ?? estimate;
    const estimated = recorded === undefined && estimate !== undefined;
    const unknown = !metadata && time === undefined;
    const undo = time !== undefined && now - time < undoMs;
    const old = time !== undefined && now - time >= minimumAgeMs;
    let reason = "expiry rechecked before deletion";
    if (metadata) reason = "required to restore kept graveyard entries";
    else if (unknown) reason = UNKNOWN_RIP_BURIAL;
    else if (undo)
      reason = estimated
        ? "undo window: estimated burial is too recent"
        : "undo window: recorded burial is too recent";
    let hold: Payload["hold"];
    if (unknown) hold = "unknown";
    else if (undo) hold = "undo";
    const candidate = {
      id: `rip graveyard: ${relative(root, path)}`,
      path,
      verdict: metadata || !scoped || unknown || undo ? "KEEP" : "RECLAIM",
      reason,
      checks: [
        {
          name: "graveyard-entry",
          ok: true,
          detail: "top-level graveyard payload",
        },
        ...(estimated
          ? [
              {
                name: "burial-time",
                ok: true,
                detail: "estimated from ctime; no burial record",
              },
            ]
          : []),
      ],
      bytes: directory ? null : stat.size,
      bytes_kind: "estimate",
      action: { kind: "delete", argv: ["removeTree", path] },
      result: null,
    } satisfies Candidate;
    if (!metadata && scoped && old && !undo)
      candidate.reason = `older than ${minimumAgeMs / 3_600_000}h${estimated ? "; burial time estimated from ctime" : ""}`;
    payloads.push({
      candidate,
      selected: scoped,
      time,
      hold,
      logical: stat.size,
      pending: directory ? [{ path, counted: true }] : [],
      identity: identity(stat),
    });
  }
  payloads.sort((a, b) =>
    a.time === b.time
      ? (a.candidate.path ?? "").localeCompare(b.candidate.path ?? "")
      : (a.time ?? Infinity) - (b.time ?? Infinity),
  );
  return { payloads, overhead };
}

/** A work budget belongs to a stage, including measurement and deletion. */
export function createRipExpiryTarget(
  options: {
    budgetMs?: number;
    clock?: () => number;
    remove?: typeof removeTree;
    availableBytes?: AvailableBytesProbe;
    policyPath?: string;
  } = {},
) {
  const budgetMs = options.budgetMs ?? RIP_EXPIRY_BUDGET_MS;
  const clock = options.clock ?? (() => performance.now());
  const states = new WeakMap<Context, Expiry>();
  const expired = (state: Expiry): boolean =>
    state.signal.aborted || clock() >= state.deadline;
  const check = (state: Expiry): void => {
    state.signal.throwIfAborted();
    if (clock() >= state.deadline)
      AbortSignal.abort(
        "graveyard expiry work budget exhausted",
      ).throwIfAborted();
  };

  // Advance a lower-bound measurement. Capacity probes stop as soon as enough
  // bytes prove overflow; they never require a complete graveyard census.
  async function measure(
    row: Payload,
    state: Expiry,
    capacityProbe = false,
    until = state.deadline,
  ): Promise<void> {
    while (row.pending.length > 0) {
      check(state);
      if (clock() >= until) return;
      if (capacityProbe && state.knownBytes > RIP_GRAVEYARD_MAX_BYTES) return;
      const entry = row.pending.pop();
      if (entry === undefined) break;
      const stat = await lstat(entry.path);
      if (!entry.counted) {
        row.logical += stat.size;
        state.knownBytes += stat.size;
      }
      // Foreign contents are retained; an unreadable directory must still reach
      // the removal guard and be reported as a foreign-owner skip.
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.uid !== (process.getuid?.() ?? 0)
      )
        continue;
      for (const name of await readdir(entry.path))
        row.pending.push({ path: join(entry.path, name), counted: false });
    }
  }

  async function overLimit(state: Expiry): Promise<boolean> {
    if (state.knownBytes > RIP_GRAVEYARD_MAX_BYTES) return true;
    // Newest first finds retained bytes; expiry still acts strictly oldest first.
    for (const row of state.payloads.toReversed()) {
      await measure(row, state, true);
      if (state.knownBytes > RIP_GRAVEYARD_MAX_BYTES) return true;
    }
    return false;
  }

  async function probeLimit(state: Expiry, ctx?: Context): Promise<void> {
    const probed = await Result.tryPromise({
      try: () => overLimit(state),
      catch: fileFailure(state.root),
    });
    // The budget running out is expected; anything unreadable leaves the size a lower bound, so say so.
    if (
      probed.isErr() &&
      probed.error._tag === "FileUnusable" &&
      !expired(state)
    )
      ctx?.log(`graveyard size is a lower bound: ${probed.error.message}`);
  }

  async function judge(
    candidate: Candidate,
    state: Expiry,
  ): Promise<Candidate | null> {
    const row = state.payloads.find(
      (item) => item.candidate.id === candidate.id,
    );
    if (row === undefined || candidate.path === null) return null;
    if (candidate.verdict === "KEEP") return candidate;
    if (expired(state))
      return {
        ...candidate,
        verdict: "ASK",
        reason: "graveyard expiry work budget exhausted; next timer continues",
      };
    const judged = await Result.tryPromise({
      try: async () => {
        check(state);
        const root = state.root;
        let parent = dirname(candidate.path ?? root);
        while (inside(root, parent)) {
          if ((await lstat(parent)).isSymbolicLink()) return null;
          parent = dirname(parent);
        }
        const stat = await lstat(candidate.path ?? root);
        if (identity(stat) !== row.identity)
          return {
            ...candidate,
            verdict: "ASK" as const,
            reason: "graveyard payload changed; retry next timer",
          };
        const found = await ripBurial(root, candidate.path ?? root);
        if (found === undefined || state.now - found.time < state.undoMs) {
          row.hold = found === undefined ? "unknown" : "undo";
          return {
            ...candidate,
            verdict: "KEEP" as const,
            reason: burialHoldReason(found),
          };
        }
        const basis = found.estimated
          ? "; burial time estimated from ctime"
          : "";
        const old = state.now - found.time >= state.ageMs;
        if (!old && !(await overLimit(state)))
          return {
            ...candidate,
            verdict: "KEEP" as const,
            reason: "graveyard is within its size limit",
          };
        // Measure this payload immediately before its action, leaving most of the
        // budget for deletion. A huge payload may have only a lower-bound estimate:
        // Age-expired trees get only 250ms: age already authorizes removal.
        // The age or overflow witness authorizes expiry independently
        // of that estimate. Removal reports the bytes actually unlinked.
        state.knownBytes += stat.size - row.logical;
        row.logical = stat.size;
        row.pending =
          stat.isDirectory() && !stat.isSymbolicLink()
            ? [{ path: candidate.path ?? root, counted: true }]
            : [];
        await measure(
          row,
          state,
          false,
          Math.min(state.deadline, clock() + (old ? 250 : 10_000)),
        );
        check(state);
        return {
          ...candidate,
          verdict: "RECLAIM" as const,
          bytes: row.logical,
          reason: old
            ? `older than ${state.ageMs / 3_600_000}h${basis}`
            : `graveyard exceeds ${RIP_GRAVEYARD_MAX_BYTES} bytes; ${capacityReason}${basis}`,
        };
      },
      catch: fileFailure(candidate.path),
    });
    return judged.isOk()
      ? judged.value
      : { ...candidate, verdict: "ASK", reason: judged.error.message };
  }

  async function candidates(
    env = process.env,
    home = homedir(),
    settings: Options = {},
  ): Promise<Candidate[]> {
    const ctx = settings.context;
    // Urgent runs should drain at unlink throughput rather than repeat timer slices.
    // Explicit test/caller budgets remain authoritative; timer defaults stay bounded.
    const pressure =
      ctx?.underPressure === true ||
      ctx?.headroom?.drives.some((drive) => drive.state !== "ok") === true;
    const stageBudgetMs =
      options.budgetMs === undefined && pressure ? budgetMs * 15 : budgetMs;
    const timeout = AbortSignal.timeout(stageBudgetMs);
    const signal =
      ctx?.signal === undefined
        ? timeout
        : AbortSignal.any([timeout, ctx.signal]);
    const deadline = clock() + stageBudgetMs;
    const root = ripGraveyardRoot(env, home);
    const now = settings.now ?? Temporal.Now.instant().epochMilliseconds;
    const availableBytes = settings.availableBytes ?? options.availableBytes;
    const policyPath = settings.policyPath ?? options.policyPath;
    const loadedAgePolicy = await loadGraveyardAgePolicy(root, {
      ...(availableBytes === undefined ? {} : { availableBytes }),
      ...(policyPath === undefined ? {} : { policyPath }),
    });
    if (loadedAgePolicy.isErr()) {
      const detail = loadedAgePolicy.error.message;
      return [
        {
          id: "rip graveyard age policy",
          path: null,
          verdict: "ASK",
          reason: `cannot load graveyard age policy: ${detail}`,
          checks: [{ name: "graveyard age policy", ok: false, detail }],
          bytes: null,
          bytes_kind: "estimate",
          action: { kind: "command", argv: [] },
          result: null,
        },
      ];
    }
    const agePolicy = loadedAgePolicy.value;
    const minimumAgeMs = Math.ceil(agePolicy.minimumAgeMinutes * 60_000);
    const undoMs = agePolicy.undoWindowMinutes * 60_000;
    const enumerated = await enumerateRipPayloads(
      root,
      settings.only,
      now,
      minimumAgeMs,
      undoMs,
    );
    const state: Expiry = {
      ...enumerated,
      knownBytes:
        enumerated.overhead +
        enumerated.payloads.reduce((sum, row) => sum + row.logical, 0),
      root,
      signal,
      deadline,
      expired: 0,
      freed: 0,
      now,
      undoMs,
      ageMs: minimumAgeMs,
      completedPayloads: 0,
      yielded: false,
    };
    if (ctx !== undefined) states.set(ctx, state);
    if (ctx?.mode === "run")
      return state.payloads
        .filter((row) => row.selected)
        .map((row) => row.candidate);
    const rows: Candidate[] = [];
    for (const row of state.payloads) {
      if (!row.selected) continue;
      const fresh = await judge(row.candidate, state);
      if (fresh === null) continue;
      rows.push(fresh);
      if (fresh.verdict === "RECLAIM") {
        state.knownBytes -= row.logical;
        state.payloads = state.payloads.filter((item) => item !== row);
      }
      if (state.yielded) break;
    }
    await probeLimit(state, ctx);
    const shortfall = capacityShortfall(state);
    if (shortfall !== null)
      rows.push({
        id: "rip graveyard capacity shortfall",
        path: root,
        verdict: "KEEP",
        reason: shortfall,
        checks: [],
        bytes: null,
        bytes_kind: "estimate",
        action: { kind: "command", argv: [] },
        result: null,
      });
    return rows;
  }

  const target = {
    name: "rip-expire",
    tier: "blind",
    incremental: true,
    fastFirst: false,
    description: {
      what: "expired rip graveyard entries",
      why: "age expiry and oldest-first capacity expiry within a work budget",
    },
    available: () => ({ available: true, skip_reason: null }),
    plan: (ctx: Context) =>
      candidates(process.env, homedir(), {
        context: ctx,
        config: ctx.config,
        ...(ctx.only === undefined ? {} : { only: ctx.only }),
      }),
    recheck: async (candidate: Candidate, ctx: Context) => {
      const state = states.get(ctx);
      if (state === undefined)
        return candidate.id === "rip graveyard age policy" ? candidate : null;
      return judge(candidate, state);
    },
    act: async (candidate: Candidate, ctx: Context) => {
      const state = states.get(ctx);
      if (candidate.path === null)
        return { ok: false, bytes_freed: 0, error: "missing graveyard path" };
      if (state === undefined)
        return {
          ok: false,
          bytes_freed: 0,
          error: "missing graveyard expiry state; plan before acting",
        };
      if (candidate.verdict !== "RECLAIM")
        return {
          ok: false,
          bytes_freed: 0,
          error: "graveyard candidate is not reclaimable",
        };
      const burial = await ripBurialTime(state.root, candidate.path);
      if (burial === undefined || state.now - burial < state.undoMs)
        return {
          ok: false,
          bytes_freed: 0,
          error:
            burial === undefined
              ? UNKNOWN_RIP_BURIAL
              : "undo window: recorded burial is too recent",
        };
      const result = await (options.remove ?? removeTree)(candidate.path, {
        uid: process.getuid?.() ?? 0,
        graveyard: true,
        incrementalGraveyard: true,
        signal: state.signal,
        progress: {
          entries: 0,
          bytes: candidate.bytes ?? 0,
          tty: ctx.progressTty === true,
          onProgress: (entries, bytes, done) =>
            ctx.reportProgress?.(
              "rip-expire",
              candidate.path ?? state.root,
              entries,
              bytes,
              done,
              "delete",
              candidate.bytes ?? undefined,
            ),
        },
        protection: {
          ownerTarget: "delete",
          processes: { openPaths: () => ({ open: [], unknown: [] }) },
          protectedPaths: ctx.config.protected ?? [],
        },
      });
      const skipped = result.refused
        .filter((row) => row.reason === "entry is owned by another uid")
        .map((row) => ({
          path: row.path,
          reason: "foreign-owner" as const,
          owner_uid: row.owner_uid,
        }));
      const failures = [
        ...result.errors.map((row) => row.error),
        ...result.refused
          .filter((row) => row.reason !== "entry is owned by another uid")
          .map((row) => row.reason),
      ];
      for (const row of skipped)
        ctx.log(`${row.path}: skipped: foreign-owner uid=${row.owner_uid}`);
      ctx.log(
        `${candidate.id}: ${result.ok ? 1 : 0} payload expired; ${result.entries_removed} entries removed (${result.entries_removed} files and directories, ${result.bytes_freed} bytes)`,
      );
      state.freed += result.bytes_freed;
      const payload = state.payloads.find(
        (row) => row.candidate.id === candidate.id,
      );
      if (payload !== undefined) {
        state.knownBytes -= payload.logical;
        // A refused or cancelled payload can have lost some children already.
        // Discard its old witness so later capacity checks cannot over-delete.
        payload.logical = 0;
        payload.pending = [{ path: candidate.path, counted: false }];
      }
      if (result.ok) {
        state.expired += 1;
        state.payloads = state.payloads.filter(
          (row) => row.candidate.id !== candidate.id,
        );
      }
      state.completedPayloads += 1;
      if ((await ctx.yieldForegroundLock?.(state.completedPayloads)) === true) {
        state.yielded = true;
        ctx.log(
          `graveyard expiry yielded after ${state.completedPayloads} payload actions for a foreground capacity waiter`,
        );
      }
      return {
        ok: result.ok || (skipped.length > 0 && failures.length === 0),
        bytes_freed: result.bytes_freed,
        error: failures.length === 0 ? null : failures.join("; "),
        ...(skipped.length === 0 ? {} : { skipped }),
      };
    },
    finish: async (ctx: Context) => {
      const state = states.get(ctx);
      if (state === undefined) return;
      if (!state.yielded) await probeLimit(state, ctx);
      const shortfall = capacityShortfall(state);
      if (shortfall !== null) ctx.log(shortfall);
      let continuation = "";
      if (state.yielded)
        continuation =
          "; yielded to a foreground capacity request; next timer continues oldest-first";
      else if (expired(state))
        continuation =
          "; budget exhausted or cancelled; next timer continues oldest-first";
      ctx.log(
        `graveyard expiry: ${state.expired} payloads expired, ${state.freed} bytes freed${continuation}`,
      );
      states.delete(ctx);
    },
  } satisfies Target;
  return { target, candidates };
}

function capacityShortfall(state: Expiry): string | null {
  if (state.knownBytes <= RIP_GRAVEYARD_MAX_BYTES) return null;
  const held = (hold: Payload["hold"]) =>
    state.payloads.filter((row) => row.hold === hold);
  const undo = held("undo");
  const unknown = held("unknown");
  return `graveyard capacity shortfall: at least ${state.knownBytes - RIP_GRAVEYARD_MAX_BYTES} bytes over soft target; ${undo.length} undo-window payloads held (at least ${undo.reduce((sum, row) => sum + row.logical, 0)} bytes); ${unknown.length} unknown-burial payloads held (at least ${unknown.reduce((sum, row) => sum + row.logical, 0)} bytes)`;
}

const expiry = createRipExpiryTarget();
const routes = new WeakMap<
  Context,
  Map<string, { target: Target; context: Context; original: Candidate }>
>();
const children = new WeakMap<Context, { target: Target; context: Context }[]>();
async function discoveredRootCandidate(root: string): Promise<Candidate[]> {
  const measurement = await Result.tryPromise({
    try: () => inspectRipGraveyard(root, 2000),
    catch: fileFailure(root),
  });
  if (measurement.isErr() && measurement.error._tag === "FileAbsent") return [];
  return [
    {
      id: `rip graveyard root: ${root}`,
      path: root,
      verdict: "KEEP",
      reason: measurement.match({
        ok: ({ complete }) =>
          complete
            ? "discovered rip graveyard"
            : "discovered rip graveyard; size is a lower bound",
        err: (error) => `discovered rip graveyard; ${error.message}`,
      }),
      checks: [{ name: "rip record", ok: true, detail: root }],
      bytes: measurement.isOk() ? measurement.value.bytes : null,
      bytes_kind: "estimate",
      action: { kind: "command", argv: [] },
      result: null,
    },
  ];
}
export function createMultiRipExpiryTarget(
  home = homedir(),
  env = process.env,
): Target {
  return {
    ...expiry.target,
    plan: async (ctx) => {
      const declared = ripGraveyardRoot(env, home);
      const roots = [
        declared,
        ...(await discoverRipGraveyards(home)).filter(
          (root) => root !== declared,
        ),
      ];
      const routesForContext = new Map<
        string,
        { target: Target; context: Context; original: Candidate }
      >();
      const instances: { target: Target; context: Context }[] = [];
      const rows: Candidate[] = [];
      for (const root of roots) {
        if (
          root !== declared &&
          ctx.mode === "plan" &&
          ctx.only === undefined
        ) {
          rows.push(...(await discoveredRootCandidate(root)));
        }
        const child = createRipExpiryTarget();
        const context = { ...ctx };
        instances.push({ target: child.target, context });
        const candidates = await child.candidates(
          { ...env, RIP_GRAVEYARD: root },
          home,
          {
            context,
            config: ctx.config,
            ...(ctx.only === undefined ? {} : { only: ctx.only }),
          },
        );
        for (const original of candidates) {
          const id =
            root === declared ? original.id : `${root}: ${original.id}`;
          routesForContext.set(id, { target: child.target, context, original });
          rows.push({ ...original, id });
        }
      }
      routes.set(ctx, routesForContext);
      children.set(ctx, instances);
      return rows;
    },
    recheck: async (candidate, ctx) => {
      const route = routes.get(ctx)?.get(candidate.id);
      if (route === undefined)
        return (await expiry.target.recheck(candidate, ctx)) ?? null;
      const checked = await route.target.recheck?.(
        route.original,
        route.context,
      );
      return checked === null || checked === undefined
        ? null
        : { ...checked, id: candidate.id };
    },
    act: async (candidate, ctx) => {
      const route = routes.get(ctx)?.get(candidate.id);
      if (route === undefined) return expiry.target.act(candidate, ctx);
      return route.target.act(
        { ...candidate, id: route.original.id },
        route.context,
      );
    },
    finish: async (ctx) => {
      if (!children.has(ctx)) return expiry.target.finish(ctx);
      for (const child of children.get(ctx) ?? [])
        await child.target.finish?.(child.context);
      children.delete(ctx);
      routes.delete(ctx);
    },
  };
}
export const purgeRip = createMultiRipExpiryTarget();
export const ripExpiryCandidates = expiry.candidates;
