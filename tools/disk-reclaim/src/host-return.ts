import { fileFailure } from "@dotfiles/shared/src/files.ts";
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
