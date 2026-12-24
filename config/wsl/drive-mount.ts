// Install the declared Google Drive drvfs entry into /etc/fstab. Existing entries and unrelated
// fstab rows are preserved; a conflicting /mnt/g entry fails with a repair instruction.
import { chmod, mkdir, rename, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { Result, errorMessage } from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { obj } from "@dotfiles/hooks/narrow.ts";

const FSTAB = "/etc/fstab";

/** Repair for a /mnt/g that is not mounted at all. One definition; link:dots and doctor print it. */
export const DRIVE_MOUNT_REPAIR =
  "mise run wsl:drive-mount && sudo mount /mnt/g";
/**
 * Repair for a stale drvfs mount (listed in /proc/mounts, stat fails ENODEV): G: went away on the
 * Windows side and the 9p mount was left behind. A lazy unmount detaches it even though stat fails.
 */
export const STALE_DRIVE_MOUNT_REPAIR =
  "sudo umount -l /mnt/g && mise run wsl:drive-mount && sudo mount /mnt/g";

/** A mount point that exists, even one whose stat fails (stale mount), is already prepared. */
export function mountDirOutcome(
  dir: string,
  error: unknown,
): Error | undefined {
  return obj(error)?.["code"] === "EEXIST"
    ? undefined
    : new Error(`cannot prepare ${dir}: ${errorMessage(error)}`);
}

async function prepareMountDir(dir: string): Promise<Error | undefined> {
  const made = await Result.tryPromise({
    try: () => mkdir(dir, { recursive: true }),
    catch: fileFailure(dir),
  });
  return made.isOk() ? undefined : mountDirOutcome(dir, made.error);
}

export function ensureFstabEntry(
  current: string,
  declaredLine: string,
): { content: string; changed: boolean; conflict?: string } {
  const expected = declaredLine.trim().split(/\s+/u);
  const active = current
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const sameMount = active.filter(
    (line) => (line.split(/\s+/u)[1] ?? "") === (expected[1] ?? ""),
  );
  if (sameMount.length > 0) {
    const exact =
      sameMount.length === 1 &&
      sameMount.every(
        (line) => line.split(/\s+/u).join(" ") === expected.join(" "),
      );
    return exact
      ? { content: current, changed: false }
      : {
          content: current,
          changed: false,
          conflict: `an existing fstab entry already owns ${expected[1]}`,
        };
  }
  const prefix =
    current.endsWith("\n") || current === "" ? current : `${current}\n`;
  return { content: `${prefix}${declaredLine.trim()}\n`, changed: true };
}

async function installFstabEntry(): Promise<Error | undefined> {
  const fragment = join(import.meta.dir, "gdrive.fstab");
  const declaration = await Result.tryPromise({
    try: () => Bun.file(fragment).text(),
    catch: fileFailure(fragment),
  });
  if (!declaration.isOk())
    return new Error(
      `cannot read config/wsl/gdrive.fstab: ${errorMessage(declaration.error)}`,
    );
  const declared = declaration.value
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("#"));
  if (declared === undefined)
    return new Error("config/wsl/gdrive.fstab has no active entry");
  const current = await Result.tryPromise({
    try: () => Bun.file(FSTAB).text(),
    catch: fileFailure(FSTAB),
  });
  if (!current.isOk())
    return new Error(`cannot read ${FSTAB}: ${errorMessage(current.error)}`);
  const update = ensureFstabEntry(current.value, declared);
  if (update.conflict !== undefined) return new Error(update.conflict);
  if (!update.changed) {
    process.stdout.write(`current: ${FSTAB} already declares ${declared}\n`);
    return undefined;
  }

  const fstabStat = await Result.tryPromise({
    try: () => stat(FSTAB),
    catch: fileFailure(FSTAB),
  });
  if (!fstabStat.isOk())
    return new Error(
      `cannot inspect ${FSTAB}: ${errorMessage(fstabStat.error)}`,
    );
  const mode = fstabStat.value.mode & 0o777;
  const temp = join(dirname(FSTAB), `.fstab.dotfiles-${randomUUID()}`);
  const written = await Result.tryPromise({
    try: async () => {
      await Bun.write(temp, update.content);
      await chmod(temp, mode);
      await rename(temp, FSTAB);
    },
    catch: fileFailure(FSTAB),
  });
  if (!written.isOk())
    return new Error(`cannot update ${FSTAB}: ${errorMessage(written.error)}`);
  process.stdout.write(`updated: ${FSTAB} with ${declared}\n`);
  return undefined;
}

async function main(): Promise<void> {
  if (process.getuid?.() !== 0) {
    const timeout = AbortSignal.timeout(20_000);
    const elevated = Bun.spawn(
      ["sudo", "-n", process.execPath, import.meta.path],
      {
        stdout: "inherit",
        stderr: "inherit",
        signal: timeout,
      },
    );
    process.exitCode = await elevated.exited;
    if (timeout.aborted) {
      process.stderr.write(
        "FATAL: sudo fstab install timed out after 20 seconds\n",
      );
      process.exitCode = 2;
    }
    return;
  }
  const mountDir = await prepareMountDir("/mnt/g");
  if (mountDir !== undefined) {
    process.stderr.write(`FATAL: ${mountDir.message}\n`);
    process.exitCode = 2;
    return;
  }
  const result = await installFstabEntry();
  if (result !== undefined) {
    process.stderr.write(`FATAL: ${result.message}\n`);
    process.exitCode = 2;
  }
}

if (import.meta.main) await main();
