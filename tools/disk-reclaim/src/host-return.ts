import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { run } from "@dotfiles/shared/src/program.ts";
import { statfs } from "node:fs/promises";
import { Result } from "@dotfiles/shared/src/result.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";

export type WslStorageSnapshot = { guestFree: number; hostCFree: number };

export async function wslStorageSnapshot(): Promise<WslStorageSnapshot | null> {
  if (process.platform !== "linux") return null;
  const result = await Result.tryPromise({
    try: async () => {
      if (!isWslDistro()) return null;
      const [guest, host] = await Promise.all([statfs("/"), statfs("/mnt/c")]);
      return {
        guestFree: guest.bavail * guest.bsize,
        hostCFree: host.bavail * host.bsize,
      };
    },
    catch: fileFailure("/mnt/c"),
  });
  // The snapshot only reports; without it nothing is compared.
  return result.isOk() ? result.value : null;
}

export async function trimWslGuest(): Promise<{ ok: boolean; detail: string }> {
  const trimmed = await run(["sudo", "-n", "fstrim", "-v", "/"], {
    timeoutMs: 120_000,
  });
  if (trimmed.isOk()) {
    const detail = `${trimmed.value.stdout}${trimmed.value.stderr}`.trim();
    return { ok: true, detail: detail === "" ? "fstrim exited 0" : detail };
  }
  const failure = trimmed.error;
  if (failure._tag === "ProgramTimedOut")
    return { ok: false, detail: "fstrim timed out after 120 seconds" };
  if (failure._tag !== "ProgramFailed")
    return { ok: false, detail: failure.message };
  const printed = `${failure.stdout}${failure.stderr}`.trim();
  return {
    ok: false,
    detail: printed === "" ? `fstrim exited ${failure.exitCode}` : printed,
  };
}

export async function sampleWslReturn(
  before: WslStorageSnapshot,
  options: {
    samples?: number;
    intervalMs?: number;
    snapshot?: () => Promise<WslStorageSnapshot | null>;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<WslStorageSnapshot> {
  const samples = options.samples ?? 10;
  const intervalMs = options.intervalMs ?? 1_000;
  const snapshot = options.snapshot ?? wslStorageSnapshot;
  const sleep = options.sleep ?? ((milliseconds) => Bun.sleep(milliseconds));
  let latest = before;
  let bestHostFree = before.hostCFree;
  for (let index = 0; index < samples; index += 1) {
    await sleep(intervalMs);
    const measured = await snapshot();
    if (measured === null) continue;
    latest = measured;
    bestHostFree = Math.max(bestHostFree, measured.hostCFree);
  }
  return { guestFree: latest.guestFree, hostCFree: bestHostFree };
}

const gib = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(1)} GiB`;
const signed = (bytes: number): string =>
  `${bytes >= 0 ? "+" : ""}${bytes} bytes`;

export function wslReturnReport(
  before: WslStorageSnapshot | null,
  after: WslStorageSnapshot | null,
): string | null {
  if (before === null || after === null) return null;
  const guestDelta = after.guestFree - before.guestFree;
  const hostDelta = after.hostCFree - before.hostCFree;
  return `disk-reclaim: WSL guest free delta ${signed(guestDelta)} (${gib(guestDelta)}); Windows host C: free delta ${signed(hostDelta)} (${gib(hostDelta)}), sampled for up to 10 seconds after fstrim.`;
}
