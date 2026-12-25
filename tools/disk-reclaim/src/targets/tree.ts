import { removeTree, removeTreeProgress } from "#src/lib/remove-tree.ts";
import type { Candidate } from "#src/model.ts";
import type { Context } from "#src/targets/index.ts";
import { defaultScanCacheDir, scanCache } from "#src/lib/scan-cache.ts";
import { z } from "@dotfiles/shared/src/zod.ts";

export async function treeBytes(
  path: string,
  report?: (entries: number, bytes: number) => void,
  signal?: AbortSignal,
  options: {
    stallMs?: number;
    workerUrl?: URL;
    timeoutMs?: number;
    cacheDir?: string;
    /** Stop the walk after this many entries; the result is then a lower bound. */
    entriesMax?: number;
    onTruncated?: () => void;
    onMetadataProgress?: (probes: number) => void;
    /**
     * performance.now() instant after which the walk stops. The result is then the bytes
     * measured so far (a lower bound) and `onTruncated` fires, exactly as for `entriesMax`.
     */
    deadline?: number;
  } = {},
): Promise<number> {
  signal?.throwIfAborted();
  return new Promise<number>((resolve, reject) => {
    const worker = new Worker(
      options.workerUrl ?? new URL("./tree-scan-worker.ts", import.meta.url),
    );
    let settled = false;
    let lastEntries = 0;
    let lastBytes = 0;
    let lastProbes = 0;
    let lastProgress = performance.now();
    let lastTick = lastProgress;
    let watchdog: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      clearInterval(watchdog);
      worker.terminate();
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      signal?.removeEventListener("abort", abort);
      reject(new Error("tree scan aborted"));
    };
    watchdog = setInterval(
      () => {
        if (settled) return;
        const tick = performance.now();
        if (options.deadline !== undefined && tick >= options.deadline) {
          settled = true;
          cleanup();
          options.onTruncated?.();
          resolve(lastBytes);
          return;
        }
        // Synchronous discovery/jj can delay delivery of worker counters.
        if (tick - lastTick > Math.max(500, (options.stallMs ?? 10_000) / 2))
          lastProgress = tick;
        lastTick = tick;
        const stalled =
          performance.now() - lastProgress >=
          (options.stallMs ?? options.timeoutMs ?? 10_000);
        if (!stalled) return;
        settled = true;
        cleanup();
        reject(new Error(`${path}: tree scan stopped: no progress`));
      },
      Math.min(250, options.stallMs ?? 10_000),
    );
    worker.addEventListener(
      "message",
      (event: MessageEvent<TreeScanMessage>) => {
        if (settled) return;
        if (event.data.kind === "activity") {
          if (event.data.probes > lastProbes) {
            lastProbes = event.data.probes;
            lastProgress = performance.now();
            options.onMetadataProgress?.(event.data.probes);
          }
          return;
        }
        if (event.data.kind === "progress") {
          lastBytes = event.data.bytes;
          if (event.data.entries > lastEntries) {
            lastEntries = event.data.entries;
            lastProgress = performance.now();
          }
          report?.(event.data.entries, event.data.bytes);
          return;
        }
        settled = true;
        cleanup();
        if (event.data.kind === "error") {
          reject(new Error(event.data.message));
          return;
        }
        report?.(event.data.entries, event.data.bytes);
        if (event.data.truncated === true) options.onTruncated?.();
        resolve(event.data.bytes);
      },
    );
    worker.addEventListener("error", (event: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(event.message));
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted === true) abort();
    else if (
      options.deadline !== undefined &&
      performance.now() >= options.deadline
    ) {
      // A walk that starts past its deadline does not start: the bound is reached at once.
      settled = true;
      cleanup();
      options.onTruncated?.();
      resolve(0);
    } else
      worker.postMessage(
        { path, cacheDir: options.cacheDir, entriesMax: options.entriesMax },
        [],
      );
  });
}

type TreeScanMessage =
  | { kind: "activity"; probes: number }
  | { kind: "progress"; entries: number; bytes: number }
  | { kind: "done"; entries: number; bytes: number; truncated?: boolean }
  | { kind: "error"; message: string };

export async function measuredTreeBytes(
  path: string,
  ctx?: Context,
  bound?: { entriesMax?: number; deadline?: number; onTruncated: () => void },
): Promise<number> {
  let lastMetadataReport = 0;
  const onMetadataProgress = (probes: number) => {
    if (performance.now() - lastMetadataReport < 2000) return;
    lastMetadataReport = performance.now();
    ctx?.reportActivity?.(
      ctx.targetName ?? path,
      `metadata ${path}: ${probes} probes`,
    );
  };
  let probes = 0;
  const cache = scanCache(
    path,
    "allocated-v1",
    ctx === undefined
      ? undefined
      : {
          ...ctx,
          onProbe: () => {
            probes++;
            onMetadataProgress(probes);
          },
        },
  );
  const cached = z.number().nonnegative().safeParse(cache.value);
  if (cached.success) {
    ctx?.reportActivity?.(ctx.targetName ?? path, `cache hit ${path}`);
    return cached.data;
  }
  ctx?.reportActivity?.(ctx.targetName ?? path, `walking ${path}`);
  const scan = { truncated: false };
  const bytes = await treeBytes(
    path,
    ctx?.reportProgress === undefined
      ? undefined
      : (entries, measuredBytes) => {
          ctx.reportProgress?.(
            ctx.targetName ?? path,
            path,
            entries,
            measuredBytes,
          );
        },
    ctx?.signal,
    {
      onMetadataProgress,
      onTruncated: () => {
        scan.truncated = true;
        bound?.onTruncated();
      },
      ...(bound?.entriesMax === undefined
        ? {}
        : { entriesMax: bound.entriesMax }),
      ...(bound?.deadline === undefined ? {} : { deadline: bound.deadline }),
      ...(ctx?.mode === "plan"
        ? { cacheDir: ctx.scanCacheDir ?? defaultScanCacheDir() }
        : {}),
    },
  );
  // A truncated walk is a lower bound: never cached as the tree's size.
  if (!scan.truncated) cache.save(bytes);
  return bytes;
}

/** Candidate whose size walk stops after `entriesMax` entries (a lower-bound estimate). */
export function treeCandidate(
  path: string,
  reason: string,
  ctx?: Context,
  entriesMax?: number,
): Promise<Candidate> {
  if (entriesMax === 0)
    return Promise.resolve({
      id: path,
      path,
      verdict: "RECLAIM",
      reason,
      checks: [],
      bytes: null,
      bytes_kind: "estimate",
      action: { kind: "delete", argv: [path] },
      result: null,
    });
  let truncated = false;
  const bound = {
    ...(entriesMax === undefined ? {} : { entriesMax }),
    onTruncated: () => {
      truncated = true;
    },
  };
  return measuredTreeBytes(path, ctx, bound).then((bytes) => ({
    id: path,
    path,
    verdict: "RECLAIM",
    reason,
    checks: [
      { name: "target exists and is a directory", ok: true, detail: path },
    ],
    bytes,
    bytes_kind: truncated ? "estimate" : "freed_now",
    action: { kind: "delete", argv: [path] },
    result: null,
  }));
}

export async function keepTreeCandidate(
  path: string,
  reason: string,
  ctx?: Context,
  measure = true,
): Promise<Candidate> {
  // Recovery must not spend its action budget sizing paths it already has to retain.
  // null means unmeasured, not an empty tree; no safety fact is inferred from its size.
  if (!measure)
    return {
      id: path,
      path,
      verdict: "KEEP",
      reason,
      checks: [],
      bytes: null,
      bytes_kind: "estimate",
      action: { kind: "delete", argv: [] },
      result: null,
    };
  return {
    ...(await treeCandidate(path, reason, ctx)),
    verdict: "KEEP",
    action: { kind: "delete", argv: [] },
  };
}

export async function deleteTree(candidate: Candidate, ctx: Context) {
  if (candidate.path === null)
    return { ok: false, bytes_freed: null, error: "missing path" };
  const result = await removeTree(candidate.path, {
    uid: process.getuid?.() ?? 0,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    ...(ctx.yieldForegroundLock === undefined
      ? {}
      : { yieldForegroundLock: ctx.yieldForegroundLock }),
    protection: {
      ownerTarget: ctx.targetName,
      procDir: ctx.procDir,
      repoRoots: [...ctx.config.repo_roots, ...ctx.config.repos],
      protectedPaths: ctx.config.protected ?? [],
      ignoreUnreadableProcs: ctx.config.ignore_unreadable_procs,
    },
    progress: await removeTreeProgress(
      candidate.path,
      candidate.bytes,
      ctx,
      candidate.bytes !== null,
    ),
  });
  return {
    ok: result.ok,
    bytes_freed: result.ok ? result.statfs_bytes_freed : null,
    error: result.ok
      ? null
      : [
          ...result.refused.map((r) => `${r.path}: ${r.reason}`),
          ...result.errors.map((e) => `${e.path}: ${e.error}`),
        ].join("; "),
  };
}
