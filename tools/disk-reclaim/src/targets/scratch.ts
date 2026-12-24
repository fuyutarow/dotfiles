import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { fileFailure, type FileFailure } from "@dotfiles/shared/src/files.ts";
import {
  createLivenessSnapshot,
  type LivenessFacts,
  type LivenessProbes,
  type LivenessRef,
} from "#src/liveness/facts.ts";
import { judge } from "#src/liveness/predicate.ts";
import {
  removeTree,
  removeTreeProgress,
  type RemoveTreeResult,
} from "#src/lib/remove-tree.ts";
import type { Candidate } from "#src/model.ts";
import type { Context, Target } from "#src/targets/index.ts";
import { measuredTreeBytes } from "#src/targets/tree.ts";

type Inspection<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; absent: boolean };
/** The session's liveness facts could not be gathered. */
class LivenessFactsUnavailable extends TaggedError("LivenessFactsUnavailable")<{
  message: string;
}> {}
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const inspect = <T>(
  path: string,
  operation: () => Awaited<T>,
): Inspection<T> => {
  const result = Result.try<T, FileFailure>({
    try: () => operation(),
    catch: fileFailure(path),
  });
  return result.isOk()
    ? { ok: true, value: result.value }
    : {
        ok: false,
        error: result.error.message,
        absent: result.error._tag === "FileAbsent",
      };
};

function candidatesUnder(root: string): LivenessRef[] {
  const refs: LivenessRef[] = [];
  // Here and below: what cannot be listed or inspected yields no candidate, so nothing is deleted.
  const slugs = inspect(root, () => readdirSync(root).toSorted());
  if (!slugs.ok) return refs;
  for (const slug of slugs.value) refs.push(...candidatesForSlug(root, slug));
  return refs;
}

function candidatesForSlug(root: string, slug: string): LivenessRef[] {
  const slugPath = join(root, slug);
  const sessions = inspect(slugPath, () => readdirSync(slugPath).toSorted());
  if (!sessions.ok) return [];
  const refs: LivenessRef[] = [];
  for (const uuid of sessions.value) {
    const ref = candidateForUuid(root, slug, slugPath, uuid);
    if (ref !== null) refs.push(ref);
  }
  return refs;
}

function candidateForUuid(
  root: string,
  slug: string,
  slugPath: string,
  uuid: string,
): LivenessRef | null {
  if (!uuidPattern.test(uuid)) return null;
  const dir = join(slugPath, uuid, "scratchpad");
  const stat = inspect(dir, () => lstatSync(dir));
  if (!stat.ok || !stat.value.isDirectory() || stat.value.isSymbolicLink())
    return null;
  const rootMatch = basename(root).match(/^claude-(\d+)$/u);
  const uid =
    rootMatch === null ? (process.getuid?.() ?? 0) : Number(rootMatch[1]);
  return { uid, slug, uuid, dir };
}

function hasDelegatedWorkspace(root: string): Inspection<boolean> {
  const entries = inspect(root, () => readdirSync(root).toSorted());
  if (!entries.ok) return entries;
  for (const name of entries.value) {
    const result = inspectDelegatedEntry(root, name);
    if (!result.ok || result.value) return result;
  }
  return { ok: true, value: false };
}

function inspectDelegatedEntry(
  root: string,
  name: string,
): Inspection<boolean> {
  const path = join(root, name);
  const stat = inspect(path, () => lstatSync(path));
  if (!stat.ok) return stat;
  if (name === ".git" && (stat.value.isFile() || stat.value.isDirectory()))
    return { ok: true, value: true };
  if (!stat.value.isDirectory() || stat.value.isSymbolicLink())
    return { ok: true, value: false };
  if (name === ".jj") {
    const marker = join(path, "repo");
    const repo = inspect(marker, () => lstatSync(marker));
    if (!repo.ok && !repo.absent) return repo;
    if (repo.ok && repo.value.isFile()) return { ok: true, value: true };
  }
  return hasDelegatedWorkspace(path);
}

export type ScratchTargetOptions = {
  home?: () => string;
  uid?: () => number;
  probes?: Partial<LivenessProbes>;
  getFacts?: (ref: LivenessRef, graceHours: number) => LivenessFacts;
  bytes?: (path: string, ctx: Context) => Promise<number | null>;
  remove?: (path: string, uid: number, ctx?: Context) => RemoveTreeResult;
};

const candidate = (
  ref: LivenessRef,
  verdict: Candidate["verdict"],
  reason: string,
  check: boolean | null,
  bytes: number | null,
): Candidate => ({
  id: ref.dir,
  path: ref.dir,
  verdict,
  reason,
  checks: [{ name: "session liveness", ok: check, detail: reason }],
  bytes,
  bytes_kind: "freed_now",
  action: { kind: "delete", argv: [ref.dir] },
  result: null,
});

const candidateBytes = async (
  path: string,
  ctx: Context,
): Promise<number | null> => {
  const result = await Result.tryPromise({
    try: () => measuredTreeBytes(path, ctx),
    catch: fileFailure(path),
  });
  // Only the size; the verdict comes from liveness.
  return result.isOk() ? result.value : null;
};

export function createScratchTarget(options: ScratchTargetOptions = {}) {
  const home = options.home ?? (() => process.env["HOME"] ?? homedir());
  const uid = options.uid ?? (() => process.getuid?.() ?? 0);
  const bytes = options.bytes ?? candidateBytes;
  const remove =
    options.remove ??
    (async (path, ownerUid, ctx) =>
      removeTree(path, {
        uid: ownerUid,
        protection: {
          ownerTarget: "scratch",
          procDir: ctx?.procDir,
          repoRoots: [
            ...(ctx?.config.repo_roots ?? []),
            ...(ctx?.config.repos ?? []),
          ],
          protectedPaths: ctx?.config.protected ?? [],
          ignoreUnreadableProcs: ctx?.config.ignore_unreadable_procs,
        },
        progress: await removeTreeProgress(path, null, ctx),
      }));
  const verdicts = {
    dead: "RECLAIM",
    live: "KEEP",
    unknown: "ASK",
  } satisfies Record<string, Candidate["verdict"]>;
  return {
    name: "scratch",
    tier: "blind",
    available: () => ({ available: true, skip_reason: null }),
    plan: async (ctx) => {
      const snapshot =
        ctx.liveness ??
        createLivenessSnapshot(ctx.config, {
          home: home(),
          ...(options.probes === undefined ? {} : { probes: options.probes }),
        });
      return Promise.all(
        ctx.config.scratch_roots.flatMap((root) =>
          candidatesUnder(root).map(async (ref) => {
            const delegated = hasDelegatedWorkspace(ref.dir);
            if (!delegated.ok)
              return candidate(
                ref,
                "ASK",
                `cannot inspect scratch workspace markers: ${delegated.error}`,
                null,
                await bytes(ref.dir, ctx),
              );
            if (delegated.value)
              return candidate(
                ref,
                "KEEP",
                "delegated: jj workspace",
                false,
                await bytes(ref.dir, ctx),
              );
            const capturedFacts = Result.try({
              try: () =>
                options.getFacts === undefined
                  ? snapshot.facts(ref)
                  : options.getFacts(ref, ctx.config.session_grace_hours),
              catch: (cause: unknown) =>
                new LivenessFactsUnavailable({ message: errorMessage(cause) }),
            });
            if (capturedFacts.isErr())
              return candidate(
                ref,
                "ASK",
                `liveness facts unavailable: ${capturedFacts.error.message}`,
                null,
                await bytes(ref.dir, ctx),
              );
            const result = judge(ref, capturedFacts.value);
            const verdict = verdicts[result.verdict];
            const check = verdict === "ASK" ? null : verdict === "RECLAIM";
            return candidate(
              ref,
              verdict,
              result.evidence.join("; "),
              check,
              await bytes(ref.dir, ctx),
            );
          }),
        ),
      );
    },
    act: async (item, ctx) => {
      if (item.path === null || item.verdict !== "RECLAIM")
        return {
          ok: false,
          bytes_freed: null,
          error: "scratch candidate is not reclaimable",
        };
      const result = await remove(item.path, uid(), ctx);
      return {
        ok: result.ok,
        bytes_freed: result.ok ? result.statfs_bytes_freed : null,
        error: result.ok
          ? null
          : [
              ...result.refused.map((row) => `${row.path}: ${row.reason}`),
              ...result.errors.map((row) => `${row.path}: ${row.error}`),
            ].join("; "),
      };
    },
  } satisfies Target;
}

export const scratch = createScratchTarget();
