import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import {
  listWorkspaces,
  expandRoot,
  storeOf,
  walkRoots,
  type Found,
  type Listed,
} from "#src/jj/discover.ts";
import { jj, unpushedRevset, workingCopyRevset } from "#src/jj/jj.ts";
import { createRunProtection, runProtection } from "#src/jj/run-guard.ts";
import type { OpenPaths } from "#src/lib/procs.ts";
import { resolveProcRoot } from "#src/lib/procs.ts";
import { createLivenessSnapshot, scratchRef } from "#src/liveness/facts.ts";
import { judge } from "#src/liveness/predicate.ts";
import { judgeWorkspace, type WorkspaceFacts } from "#src/jj/safety.ts";
import { scanWorkspace } from "#src/jj/scan.ts";
import {
  removeTree,
  removeTreeProgress,
  type RemoveTreeOptions,
} from "#src/lib/remove-tree.ts";
import type { ActionResult, Candidate } from "#src/model.ts";
import type { Context, Target } from "#src/targets/index.ts";
import { measuredTreeBytes } from "#src/targets/tree.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import { scanCache, checkScanDeadline } from "#src/lib/scan-cache.ts";
import { protectedReason } from "#src/lib/protected.ts";

export type WorkspacesOptions = {
  jj?: typeof jj;
  runProtection?: typeof runProtection;
  /** opt-in: `jj git fetch` each store before judging (a fresher remote view) */
  fetch?: boolean;
  /** scratch liveness from the liveness module; absent = unknown, so scratch workspaces ASK */
  sessionDead?: (path: string) => boolean | null;
  /** process probe; the default fails closed on any unreadable same-uid /proc entry */
  openPaths?: (dir: string) => OpenPaths;
  owner?: RemoveTreeOptions["owner"];
  immutable?: RemoveTreeOptions["immutable"];
  discover?: (roots: string[]) => Found;
  list?: typeof listWorkspaces;
  /** Time bounds for one plan; defaults are the declared WORKSPACES_* constants below. */
  budget?: { planMs?: number; workspaceMs?: number };
};

/** Declared bound on one workspaces plan (discovery, judgement and sizing together). */
export const WORKSPACES_PLAN_BUDGET_MS = 10 * 60_000;
/** Declared bound on the walks for one workspace: its judgement scan and its size walk. */
export const WORKSPACES_WORKSPACE_BUDGET_MS = 60_000;

/**
 * A plan-wide deadline. Every walk stops at a deadline and reports a bounded result
 * (a named "not judged" row or a lower-bound size), never a silent partial one.
 */
type PlanBudget = {
  planMs: number;
  workspaceMs: number;
  deadline: number;
  /** set when a bound stopped any walk or row; the plan is then incomplete */
  hit: boolean;
};
const planExpired = (budget: PlanBudget): boolean => {
  const expired = performance.now() >= budget.deadline;
  if (expired) budget.hit = true;
  return expired;
};
const workspaceDeadline = (budget: PlanBudget): number =>
  Math.min(budget.deadline, performance.now() + budget.workspaceMs);
/** Size one tree within the bounds; a bounded walk is a lower bound (`truncated`). */
async function boundedBytes(
  path: string,
  ctx: Context,
  budget: PlanBudget,
): Promise<{ bytes: number | null; truncated: boolean }> {
  if (planExpired(budget)) return { bytes: null, truncated: false };
  let truncated = false;
  const bytes = (
    await Result.tryPromise({
      try: () =>
        measuredTreeBytes(path, ctx, {
          deadline: workspaceDeadline(budget),
          onTruncated: () => {
            truncated = true;
            budget.hit = true;
          },
        }),
      catch: fileFailure(path),
    })
  )
    // Only the size is unknown then; the verdict does not come from it.
    .unwrapOr(null);
  return { bytes, truncated };
}
const lowerBound = (budget: PlanBudget): string =>
  `size is a lower bound: walk stopped at the ${budget.workspaceMs} ms workspace bound`;
function annotateLowerBound(candidate: Candidate, budget: PlanBudget): void {
  candidate.bytes_kind = "estimate";
  candidate.reason = `${candidate.reason}; ${lowerBound(budget)}`;
}
/** Fill a row's size when the plan has not measured it, within the bounds. */
async function sizeRow(
  candidate: Candidate,
  ctx: Context,
  budget: PlanBudget,
): Promise<void> {
  if (candidate.bytes !== null || candidate.path === null) return;
  const sized = await boundedBytes(candidate.path, ctx, budget);
  candidate.bytes = sized.bytes;
  if (sized.truncated) annotateLowerBound(candidate, budget);
}

const real = (path: string): string => {
  return Result.try({
    try: () => realpathSync(path),
    catch: fileFailure(path),
    // A path that cannot be resolved is still compared as written.
  }).unwrapOr(resolve(path));
};
const under = (path: string, dir: string): boolean =>
  path === dir || path.startsWith(`${dir}/`);
const processComm = (pid: number, procDir?: string): string => {
  const file = join(resolveProcRoot(procDir), String(pid), "comm");
  const result = Result.try({
    try: () => readFileSync(file, "utf8"),
    catch: fileFailure(file),
  });
  if (result.isErr()) return "unreadable";
  const comm = result.value.trim();
  return comm === "" ? "unknown" : comm;
};
const WorkspaceScanFacts = z.object({
  fresh: z.object({ ok: z.boolean().nullable(), detail: z.string() }),
  unpushed: z.array(z.string()).nullable(),
  conflicts: z.array(z.string()).nullable(),
  bookmarks: z.array(z.string()).nullable(),
  foreign: z.array(z.string()).nullable(),
  lastFetch: z.string(),
});

const ask = (
  id: string,
  path: string | null,
  reason: string,
  name: string,
  check: string,
): Candidate => ({
  id,
  path,
  verdict: "ASK",
  reason,
  checks: [{ name: check, ok: false, detail: reason }],
  bytes: null,
  bytes_kind: "estimate",
  action: { kind: "jj-forget+delete", argv: [name] },
  result: null,
});

const FORGET = (store: string, name: string) => [
  "jj",
  "-R",
  store,
  "workspace",
  "forget",
  name,
];

function ids(store: string, revset: string, runJj: typeof jj): string[] | null {
  const run = runJj([
    "-R",
    store,
    "--ignore-working-copy",
    "log",
    "--no-graph",
    "-r",
    revset,
    "-T",
    'change_id.short() ++ "\\n"',
  ]);
  return run.ok ? run.stdout.split("\n").filter((l) => l !== "") : null;
}
function lastFetch(store: string, runJj: typeof jj): string {
  const run = runJj([
    "-R",
    store,
    "--ignore-working-copy",
    "op",
    "log",
    "--no-graph",
    "--limit",
    "2000",
    "-T",
    'time.end().format("%Y-%m-%d %H:%M:%S") ++ "\\t" ++ description.first_line() ++ "\\n"',
  ]);
  if (!run.ok) return "last fetch unknown (op log unreadable)";
  const hit = run.stdout
    .split("\n")
    .find((line) => /\tfetch from git remote/u.test(line));
  return hit === undefined
    ? "no fetch in the op log: remote view is as of the last push or clone"
    : `remote view as of last fetch ${hit.split("\t")[0]}`;
}

async function storeCandidates(
  store: string,
  context: Context,
  options: WorkspacesOptions,
  covered: Set<string>,
  log: (line: string) => void,
  budget: PlanBudget,
): Promise<Candidate[]> {
  let fetchError: string | null = null;
  if ((options.fetch ?? context.fetch) === true) {
    const fetched = (options.jj ?? jj)(["-R", store, "git", "fetch"]);
    if (!fetched.ok) {
      fetchError = `fetch failed in ${store}: ${fetched.stderr.trim().split("\n")[0]}`;
      log(`workspaces: ${fetchError}`);
    }
  }
  const listingCache = scanCache(store, "workspace-list-v1", context, [
    join(store, ".jj/repo/op_heads"),
    join(store, ".jj/repo/workspace_store/index"),
  ]);
  const savedListing = z
    .array(z.object({ name: z.string(), root: z.string().nullable() }))
    .safeParse(listingCache.value);
  const { listed, error } =
    options.list === undefined && savedListing.success
      ? { listed: savedListing.data, error: null }
      : (options.list ?? listWorkspaces)(store);
  if (listed !== null && !savedListing.success) listingCache.save(listed);
  if (listed === null) {
    const message = `workspaces: cannot list ${store}: ${error}`;
    log(message);
    context.reportPlanError?.(message, true);
    return [];
  }
  const candidates: Candidate[] = [];
  for (const entry of listed) {
    checkScanDeadline(context);
    if (entry.root !== null) covered.add(entry.root);
    if (entry.name === "default" || entry.root === store) continue;
    if (fetchError === null) {
      candidates.push(await evaluate(store, entry, context, options, budget));
      continue;
    }
    candidates.push(
      ask(
        entry.root ?? `${store}#${entry.name}`,
        entry.root,
        fetchError,
        entry.name,
        "remote fetch",
      ),
    );
  }
  return candidates;
}

async function gather(
  store: string,
  name: string,
  root: string,
  ctx: Context,
  options: WorkspacesOptions,
  budget: PlanBudget,
): Promise<WorkspaceFacts> {
  checkScanDeadline(ctx);
  const snapshot = ctx.liveness ?? createLivenessSnapshot(ctx.config);
  const open = (options.openPaths ?? snapshot.openPaths)(root);
  const scratch = ctx.config.scratch_roots
    .map(real)
    .some((s) => under(root, s));
  const ref = scratchRef(root, ctx.config.scratch_roots);
  const liveness =
    ref === null ? "unknown" : judge(ref, snapshot.facts(ref)).verdict;
  let verdict: boolean | null = null;
  if (options.sessionDead !== undefined) verdict = options.sessionDead(root);
  else if (liveness !== "unknown") verdict = liveness === "dead";
  let session: WorkspaceFacts["session"] = null;
  if (scratch) {
    let detail = "session is live";
    if (verdict === null) detail = "session liveness unknown";
    else if (verdict) detail = "session is dead";
    session = { ok: verdict, detail };
  }
  // Filesystem metadata alone cannot invalidate a configuration-dependent classification.
  const policy = JSON.stringify(
    [...new Set(ctx.config.regenerable_ignored)].toSorted(),
  );
  const cache = scanCache(root, `workspace-facts-v3:${policy}`, ctx, [
    join(root, ".jj/working_copy/tree_state"),
    join(store, ".jj/repo/op_heads"),
    join(store, ".jj/repo/workspace_store/index"),
  ]);
  const saved = WorkspaceScanFacts.safeParse(cache.value);
  if (saved.success) {
    ctx.reportActivity?.("workspaces", `cache hit facts ${root}`);
    return { ...saved.data, open, session };
  }
  let fresh: WorkspaceFacts["fresh"];
  let treeStateMs: number | null = null;
  if (
    ctx.mode === "run" &&
    (open.open.length > 0 ||
      open.unknown.length > 0 ||
      (session !== null && session.ok !== true))
  ) {
    fresh = {
      ok: null,
      detail: "snapshot refused until process and session safety pass",
    };
  } else if (ctx.mode === "run") {
    // Under the lock: snapshot the working copy; any warning means jj could not record everything.
    const status = (options.jj ?? jj)(["-R", root, "status"]);
    if (!status.ok) {
      fresh = {
        ok: null,
        detail: `jj status failed: ${status.stderr.trim().split("\n")[0]}`,
      };
    } else if (/warning/iu.test(status.stderr)) {
      fresh = {
        ok: false,
        detail: `snapshot warning: ${status.stderr.trim().split("\n")[0]}`,
      };
    } else {
      fresh = { ok: true, detail: "snapshotted without warnings" };
    }
  } else {
    const file = join(root, ".jj", "working_copy", "tree_state");
    const treeState = Result.try({
      try: () => statSync(file).mtimeMs,
      catch: fileFailure(file),
    });
    if (treeState.isOk()) {
      treeStateMs = treeState.value;
      fresh = { ok: true, detail: "no tracked file newer than tree_state" };
    } else {
      fresh = {
        ok: null,
        detail: `tree_state unreadable: ${treeState.error.message}`,
      };
    }
  }
  // `file list` prints cwd-relative paths, so it runs from the workspace root.
  const tracked = (options.jj ?? jj)(
    ["--ignore-working-copy", "file", "list"],
    root,
  );
  let foreign: string[] | null = null;
  if (tracked.ok) {
    const scan = await scanWorkspace(
      root,
      tracked.stdout.split("\n").filter((l) => l !== ""),
      ctx.config.regenerable_ignored,
      treeStateMs,
      workspaceDeadline(budget),
    );
    if (scan.bounded === true) {
      // Neither the freshness nor the foreign-entry verdict is complete: both stay unknown (ASK).
      budget.hit = true;
      fresh = {
        ok: null,
        detail: `scan stopped at the ${budget.workspaceMs} ms workspace bound before the freshness check finished`,
      };
    } else {
      foreign = scan.foreign;
    }
    if (scan.bounded !== true && scan.newer.length > 0)
      fresh = {
        ok: false,
        detail: `modified since the last snapshot: ${scan.newer.slice(0, 3).join(", ")}`,
      };
  } else if (fresh.ok === true) {
    fresh = { ok: null, detail: "jj file list failed" };
  }
  const unpushed = unpushedRevset(name);
  const facts = {
    fresh,
    unpushed: ids(
      store,
      `${unpushed} ~ (empty() & description(exact:""))`,
      options.jj ?? jj,
    ),
    conflicts: ids(store, `${unpushed} & conflicts()`, options.jj ?? jj),
    bookmarks: ids(store, `${unpushed} & bookmarks()`, options.jj ?? jj),
    foreign,
    open,
    session,
    lastFetch: lastFetch(store, options.jj ?? jj),
  };
  if (
    facts.fresh.ok !== null &&
    facts.unpushed !== null &&
    facts.conflicts !== null &&
    facts.bookmarks !== null &&
    facts.foreign !== null
  )
    cache.save({ ...facts, open: undefined, session: undefined });
  return facts;
}

const FoundRoots = z.object({
  stores: z.array(z.string()),
  workspaces: z.array(z.string()),
});
function cachedWorkspaceRoots(
  patterns: string[],
  ctx: Context,
  budget: PlanBudget,
): Found {
  const found: Found = { stores: [], workspaces: [] };
  for (const root of patterns.flatMap((pattern) => expandRoot(pattern))) {
    checkScanDeadline(ctx);
    const cache = scanCache(root, "workspace-discovery-v1", ctx);
    const saved = FoundRoots.safeParse(cache.value);
    const walk = { bounded: false };
    const current = saved.success
      ? saved.data
      : walkRoots([root], {
          deadline: budget.deadline,
          onBounded: () => {
            walk.bounded = true;
            budget.hit = true;
          },
        });
    if (saved.success)
      ctx.reportActivity?.("workspaces", `cache hit discovery ${root}`);
    // A bounded walk is partial: caching it would hide the missing workspaces on later plans.
    else if (!walk.bounded) cache.save(current);
    found.stores.push(...current.stores);
    found.workspaces.push(...current.workspaces);
  }
  return found;
}

const failAction = (error: string): ActionResult => ({
  ok: false,
  bytes_freed: null,
  error,
});

async function evaluate(
  store: string,
  entry: Listed,
  ctx: Context,
  options: WorkspacesOptions,
  budget: PlanBudget,
): Promise<Candidate> {
  const { name, root } = entry;
  const id = root ?? `${store}#${name}`;
  if (root === null)
    return ask(
      id,
      null,
      `root of workspace ${name} could not be determined`,
      name,
      "workspace root",
    );
  if (planExpired(budget))
    return ask(
      id,
      root,
      `plan bound of ${budget.planMs} ms reached before this workspace was judged; not judged`,
      name,
      "plan time bound",
    );
  const run = await (options.runProtection ?? runProtection)(store, root);
  if (run !== null) return ask(id, root, run, name, "run judged and landed");
  const present = Result.try({
    try: () => statSync(root),
    catch: fileFailure(root),
  });
  if (present.isErr() && present.error._tag === "FileUnusable")
    return ask(id, root, present.error.message, name, "workspace directory");
  if (present.isErr()) {
    return {
      id,
      path: root,
      verdict: "RECLAIM",
      reason: `listed by ${store} but its directory is gone; forget is bookkeeping only, commits stay in the store`,
      checks: [{ name: "directory missing", ok: true, detail: root }],
      bytes: 0,
      bytes_kind: "freed_now",
      action: { kind: "jj-forget", argv: FORGET(store, name) },
      result: null,
    };
  }
  const stat = lstatSync(root);
  const marker = Result.try({
    try: () => lstatSync(join(root, ".jj", "repo")).isFile(),
    catch: fileFailure(join(root, ".jj", "repo")),
    // A marker that cannot be read does not prove a secondary workspace: ASK below.
  }).unwrapOr(false);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !marker ||
    root === "/" ||
    root === real(homedir()) ||
    under(store, root)
  ) {
    return ask(
      id,
      root,
      "listed workspace root is not a plain secondary-workspace directory",
      name,
      "workspace directory",
    );
  }
  const judged = judgeWorkspace(
    await gather(store, name, root, ctx, options, budget),
  );
  const sized = await boundedBytes(root, ctx, budget);
  return {
    id,
    path: root,
    verdict: judged.verdict,
    reason: sized.truncated
      ? `${judged.reason}; ${lowerBound(budget)}`
      : judged.reason,
    checks: judged.checks,
    bytes: sized.bytes,
    bytes_kind:
      judged.verdict === "RECLAIM" && !sized.truncated
        ? "freed_now"
        : "estimate",
    action: { kind: "jj-forget+delete", argv: FORGET(store, name) },
    result: null,
  };
}

export function createWorkspacesTarget(
  options: WorkspacesOptions = {},
): Target {
  return {
    name: "workspaces",
    tier: "blind",
    available: () =>
      Bun.which("jj") === null
        ? { available: false, skip_reason: "jj is not installed" }
        : { available: true, skip_reason: null },
    plan: async (ctx) => {
      const planOptions = {
        ...options,
        runProtection: options.runProtection ?? createRunProtection(),
      };
      const planMs = options.budget?.planMs ?? WORKSPACES_PLAN_BUDGET_MS;
      const budget: PlanBudget = {
        planMs,
        workspaceMs:
          options.budget?.workspaceMs ?? WORKSPACES_WORKSPACE_BUDGET_MS,
        deadline: performance.now() + planMs,
        hit: false,
      };
      const context = {
        ...ctx,
        liveness:
          ctx.liveness ??
          createLivenessSnapshot(
            ctx.config,
            ctx.procDir === undefined
              ? {}
              : { procs: { procRoot: ctx.procDir } },
          ),
      };
      const roots = [
        ...ctx.config.repo_roots,
        ...ctx.config.scratch_roots,
        ...ctx.config.repos,
      ];
      const found =
        options.discover === undefined
          ? cachedWorkspaceRoots(roots, ctx, budget)
          : options.discover(roots);
      const stores = new Set(found.stores);
      for (const workspace of found.workspaces) {
        const store = storeOf(workspace);
        if (store !== null) stores.add(store);
      }
      const candidates: Candidate[] = [];
      const covered = new Set<string>();
      for (const store of [...stores].toSorted()) {
        checkScanDeadline(ctx);
        candidates.push(
          ...(await storeCandidates(
            store,
            context,
            planOptions,
            covered,
            ctx.log,
            budget,
          )),
        );
      }
      for (const dir of found.workspaces) {
        if (covered.has(dir)) continue;
        const store = storeOf(dir);
        let reason = `orphan: not listed by its store ${store} (forgotten or never registered)`;
        if (store === null)
          reason =
            "orphan: the store this workspace points at is missing, so jj cannot evaluate its working copy";
        candidates.push(ask(dir, dir, reason, "orphan", "listed by its store"));
      }
      const rows: Candidate[] = [];
      for (const candidate of candidates) {
        checkScanDeadline(ctx);
        await sizeRow(candidate, ctx, budget);
        if (candidate.path === null || candidate.verdict !== "RECLAIM") {
          rows.push(candidate);
          continue;
        }
        const protection = await protectedReason(candidate.path, {
          procDir: ctx.procDir,
          repoRoots: [...ctx.config.repo_roots, ...ctx.config.repos],
          protectedPaths: ctx.config.protected ?? [],
          ignoreUnreadableProcs: ctx.config.ignore_unreadable_procs,
        });
        if (protection === null) {
          rows.push(candidate);
          continue;
        }
        candidate.verdict =
          protection === "process paths are unknown" ? "ASK" : "KEEP";
        candidate.reason = `protected: ${protection}`;
        candidate.action.argv = [];
        rows.push(candidate);
      }
      if (budget.hit)
        ctx.reportPlanError?.(
          `workspaces: plan incomplete: the ${budget.planMs} ms plan bound or the ${budget.workspaceMs} ms workspace bound stopped part of the scan; rows marked "not judged" or "lower bound" are not final`,
          true,
        );
      return rows;
    },
    act: async (candidate, ctx): Promise<ActionResult> => {
      const fail = failAction;
      const argv = candidate.action.argv;
      const [bin, flag, store, ...rest] = argv;
      const name = rest[2];
      if (
        bin !== "jj" ||
        flag !== "-R" ||
        store === undefined ||
        rest[0] !== "workspace" ||
        rest[1] !== "forget" ||
        name === undefined ||
        rest.length !== 3
      ) {
        return fail("malformed forget argv");
      }
      if (name === "default") return fail("refusing the default workspace");
      const path = candidate.path;
      if (path === null) return fail("missing path");
      if (ctx.recordRecovery === undefined)
        return fail("refusing to forget without a recovery record");
      const wc = jj([
        "-R",
        store,
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        workingCopyRevset(name),
        "-T",
        "commit_id",
      ]);
      const op = jj([
        "-R",
        store,
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "--limit",
        "1",
        "-T",
        "id",
      ]);
      const commit = wc.stdout.trim();
      const opId = op.stdout.trim();
      if (!wc.ok || !op.ok || commit === "" || opId === "")
        return fail("cannot read the recovery commit and operation");
      const inspect = () =>
        Result.try({ try: () => lstatSync(path), catch: fileFailure(path) });
      const before = inspect();
      if (before.isErr() && before.error._tag === "FileUnusable")
        return fail(before.error.message);
      const dir = before.unwrapOr(null);
      // A final fresh scan precedes forget; never reuse the plan's process snapshot here.
      const snapshot = (
        ctx.liveness ??
        createLivenessSnapshot(
          ctx.config,
          ctx.procDir === undefined ? {} : { procs: { procRoot: ctx.procDir } },
        )
      ).refresh();
      const busy = (options.openPaths ?? snapshot.openPaths)(path);
      if (dir !== null && (busy.open.length > 0 || busy.unknown.length > 0)) {
        const evidence = [
          ...busy.open.map(
            ({ pid, via, path: openPath }) =>
              `pid ${pid} comm ${processComm(pid, ctx.procDir)} ${via}=${openPath}`,
          ),
          ...busy.unknown.map((detail) => {
            const pid = /pid (\d+)/u.exec(detail)?.[1];
            return pid === undefined
              ? `unreadable: ${detail}`
              : `pid ${pid} comm ${processComm(Number(pid), ctx.procDir)} ${detail}`;
          }),
        ];
        ctx.log(`workspace process check refused: ${evidence.join("; ")}`);
        return fail("a process may be using the workspace");
      }
      if (candidate.action.kind === "jj-forget+delete") {
        const removalOptions = {
          uid: process.getuid?.() ?? 0,
          ...(options.owner === undefined ? {} : { owner: options.owner }),
          ...(options.immutable === undefined
            ? {}
            : { immutable: options.immutable }),
          protection: {
            ownerTarget: "workspaces",
            procDir: ctx.procDir,
            repoRoots: [...ctx.config.repo_roots, ...ctx.config.repos],
            protectedPaths: ctx.config.protected ?? [],
            ignoreUnreadableProcs: ctx.config.ignore_unreadable_procs,
          },
        } satisfies Omit<RemoveTreeOptions, "progress">;
        const preflight = await removeTree(path, {
          ...removalOptions,
          dryRun: true,
          allowListedWorkspace: path,
          progress: false,
        });
        if (!preflight.ok) {
          const details = [
            ...preflight.refused.map((item) => `${item.path}: ${item.reason}`),
            ...preflight.errors.map((item) => `${item.path}: ${item.error}`),
          ];
          return fail(
            `workspace deletion preflight failed: ${details.join("; ")}`,
          );
        }
      }
      // 1. recovery is durable before anything is destroyed
      const run = await (options.runProtection ?? runProtection)(store, path);
      if (run !== null) return fail(run);
      ctx.recordRecovery(candidate, {
        repo: store,
        workspace: name,
        commit_id: commit,
        op_id: opId,
      });
      // 2. forget
      const forgot = jj(argv.slice(1));
      if (!forgot.ok)
        return fail(`jj workspace forget failed: ${forgot.stderr.trim()}`);
      if (candidate.action.kind === "jj-forget")
        return { ok: true, bytes_freed: 0, error: null };
      // 3. re-stat: the directory must be the very one that was judged
      const inspected = inspect();
      if (inspected.isErr() && inspected.error._tag === "FileUnusable")
        return fail(
          `workspace forgotten but left in place: ${inspected.error.message}`,
        );
      const after = inspected.unwrapOr(null);
      if (after === null) return { ok: true, bytes_freed: 0, error: null };
      if (
        dir === null ||
        after.isSymbolicLink() ||
        !after.isDirectory() ||
        after.ino !== dir.ino ||
        after.dev !== dir.dev
      ) {
        return fail(
          "workspace forgotten but the directory changed since judgement; left in place as an orphan",
        );
      }
      // 4. real delete
      const removed = await removeTree(path, {
        forgottenWorkspaceCommit: { path, commit },
        uid: process.getuid?.() ?? 0,
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.immutable === undefined
          ? {}
          : { immutable: options.immutable }),
        protection: {
          ownerTarget: "workspaces",
          procDir: ctx.procDir,
          repoRoots: [...ctx.config.repo_roots, ...ctx.config.repos],
          protectedPaths: ctx.config.protected ?? [],
          ignoreUnreadableProcs: ctx.config.ignore_unreadable_procs,
        },
        progress: await removeTreeProgress(path, candidate.bytes, ctx),
      });
      return {
        ok: removed.ok,
        bytes_freed: removed.ok ? removed.statfs_bytes_freed : null,
        error: removed.ok
          ? null
          : `workspace forgotten; delete incomplete, left as an orphan: ${[...removed.refused.map((r) => `${r.path}: ${r.reason}`), ...removed.errors.map((e) => `${e.path}: ${e.error}`)].join("; ")}`,
      };
    },
  };
}

export const workspaces = createWorkspacesTarget();
