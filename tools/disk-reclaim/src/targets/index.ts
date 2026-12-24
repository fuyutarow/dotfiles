import type {
  ActionResult,
  Candidate,
  Config,
  Headroom,
  Tier,
} from "#src/model.ts";
import type { LivenessSnapshot } from "#src/liveness/facts.ts";
import { clean } from "#src/targets/clean.ts";
import { builds } from "#src/targets/builds.ts";
import { purgeRip } from "#src/targets/rip-expire.ts";
import { vhdx } from "#src/targets/vhdx.ts";
import { tmpfs } from "#src/targets/tmpfs.ts";

export type Context = {
  mode: "plan" | "run";
  scanCacheDir?: string | undefined;
  signal?: AbortSignal;
  /** Whether the user named this target instead of receiving it through a tier. */
  explicit?: boolean;
  config: Config;
  /** The exact plan-scoped measurement; a target uses it to judge its own drive. */
  headroom?: Headroom;
  underPressure?: boolean;
  /** Limit a graveyard or tmpfs target to this one subtree (absolute path). */
  only?: string | undefined;
  host?: string;
  progress?: boolean | undefined;
  progressTty?: boolean | undefined;
  reportProgress?:
    | ((
        target: string,
        root: string,
        entries: number,
        bytes: number,
        done?: boolean,
        phase?: "scan" | "delete",
        totalBytes?: number,
      ) => void)
    | undefined;
  targetName?: string | undefined;
  procDir?: string | undefined;
  verbose?: boolean | undefined;
  reportActivity?: ((unit: string, task: string) => void) | undefined;
  reportPlanError?: ((message: string, partial?: boolean) => void) | undefined;
  reportProcessFailures?:
    | ((summary: string, details: string[]) => void)
    | undefined;
  /** One facts snapshot per plan, refreshed under the lock before actions. */
  liveness?: LivenessSnapshot;
  log: (message: string) => void;
  /** Rip expiry may yield the run lock after a complete payload action. */
  yieldForegroundLock?:
    | ((payloadsCompleted: number) => boolean | Promise<boolean>)
    | undefined;
  foregroundLockYielded?: (() => boolean) | undefined;
  foregroundLockYieldReceipt?:
    | (() =>
        | {
            payloads_completed: number;
            reason: string;
          }
        | undefined)
    | undefined;
};
export type Availability = { available: boolean; skip_reason: string | null };
export interface Target {
  name: string;
  tier: Tier;
  /** Run previews enumerate ownership only; measurement is deferred until each recheck. */
  incremental?: boolean;
  /** Persist a fair action cursor across bounded recovery invocations. */
  resumeCandidates?: boolean;
  description?: { what: string; why: string };
  available(this: void, ctx: Context): Availability | Promise<Availability>;
  plan(this: void, ctx: Context): Candidate[] | Promise<Candidate[]>;
  act(
    this: void,
    candidate: Candidate,
    ctx: Context,
  ): ActionResult | Promise<ActionResult>;
  /**
   * Re-judge one candidate against the stage's single liveness snapshot, without
   * re-planning the whole target. Omitted means the engine re-plans the target.
   */
  recheck?(
    this: void,
    candidate: Candidate,
    ctx: Context,
  ): Candidate | null | Promise<Candidate | null>;
  /** Runs once after the stage's last candidate (per-stage measurements and summaries). */
  finish?(this: void, ctx: Context): void | Promise<void>;
  /** Act on the cheapest candidates (fewest measured bytes) first; unmeasured ones go last. */
  fastFirst?: boolean;
}
// Registry order is execution order.
export const registry: Target[] = [
  {
    ...tmpfs,
    description: {
      what: "stale temporary directories and RAM-backed rip graveyards",
      why: "recover tmpfs inodes without touching active session data",
    },
  },
  {
    ...clean,
    description: {
      what: "regenerable package caches",
      why: "recover cache space",
    },
  },
  {
    ...builds,
    description: {
      what: "regenerable build directories",
      why: "kondo --all parity",
    },
  },
  {
    ...purgeRip,
  },
  {
    ...vhdx,
    description: {
      what: "elevated VHDX compaction procedure",
      why: "plan only; run refuses",
    },
  },
];
