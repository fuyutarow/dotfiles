import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import type { Plan } from "#src/model.ts";

export const Fingerprint = z.object({
  dev: z.number().nonnegative(),
  ino: z.number().nonnegative(),
  size: z.number().nonnegative(),
  mtime: z.number().nonnegative(),
});
export const ReclaimRecord = z.object({
  target: z.string().min(1),
  host: z.string().min(1),
  path: z
    .string()
    .refine(
      (path) => isAbsolute(path) || /^[A-Za-z]:[\\/]/u.test(path),
      "expected an absolute local or Windows path",
    ),
  bytes_allocated: z.number().nonnegative().nullable(),
  regen: z.boolean(),
  holders: z.array(z.string()),
  verdict: z.enum(["safe", "ask", "deny", "keep"]),
  reason: z.string(),
  fingerprint: Fingerprint.nullable(),
});
export type ReclaimRecord = z.output<typeof ReclaimRecord>;

const regenTargets = new Set(["clean", "builds"]);
const holdersOf = (candidate: Plan["targets"][number]["candidates"][number]) =>
  candidate.checks.flatMap((check) =>
    check.name === "not in use" && check.ok !== true ? [check.detail] : [],
  );
const verdictOf = (
  verdict: Plan["targets"][number]["candidates"][number]["verdict"],
): ReclaimRecord["verdict"] => {
  if (verdict === "RECLAIM") return "safe";
  if (verdict === "ASK") return "ask";
  return "keep";
};

export async function fingerprint(
  path: string,
): Promise<ReclaimRecord["fingerprint"]> {
  const stat = await lstat(path);
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtime: stat.mtimeMs,
  };
}

export async function recordsFromPlan(plan: Plan): Promise<ReclaimRecord[]> {
  const groups = await Promise.all(
    plan.targets.map(async (target) =>
      Promise.all(
        target.candidates.map(async (candidate) => {
          const path = candidate.path;
          if (path === null) return null;
          const localFingerprint = await Result.tryPromise({
            try: () => fingerprint(path),
            catch: fileFailure(path),
          }).then((result) =>
            result.match({ ok: (value) => value, err: () => null }),
          );
          // Unfingerprinted, for any reason, means not proposed.
          if (localFingerprint === null) return null;
          const value = {
            target: target.name,
            host: plan.host,
            path,
            bytes_allocated: candidate.bytes,
            regen: regenTargets.has(target.name),
            holders: holdersOf(candidate),
            verdict: verdictOf(candidate.verdict),
            reason: candidate.reason,
            fingerprint: localFingerprint,
          };
          const parsed = ReclaimRecord.safeParse(value);
          return parsed.success ? parsed.data : null;
        }),
      ),
    ),
  );
  return groups.flat().filter((record) => record !== null);
}
