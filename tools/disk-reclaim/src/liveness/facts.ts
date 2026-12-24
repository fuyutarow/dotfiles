import {
  collectProcesses,
  type OpenPaths,
  type ProcessSnapshot,
  type ProcOptions,
} from "#src/lib/procs.ts";
import type { Config } from "#src/model.ts";

export type LivenessSnapshot = {
  openPaths: (dir: string) => OpenPaths;
};

/** Lazy, bounded to one plan. Process evidence is reused by every target. */
export function createLivenessSnapshot(
  config: Config,
  options: { procs?: ProcOptions } = {},
): LivenessSnapshot {
  let processes: ProcessSnapshot | undefined;
  const getProcesses = () =>
    (processes ??= collectProcesses({
      ...options.procs,
      uid: process.getuid?.() ?? 0,
      ignoreUnreadableProcs: config.ignore_unreadable_procs,
    }));
  return {
    openPaths: (dir) => getProcesses().openPaths(dir),
  };
}
