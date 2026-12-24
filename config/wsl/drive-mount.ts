// Install the declared Google Drive drvfs entry into /etc/fstab. Existing entries and unrelated
// fstab rows are preserved; a conflicting /mnt/g entry fails with a repair instruction.
import { chmod, mkdir, rename, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { entry } from "@dotfiles/shared/src/entry.ts";
import { fileFailure, type FileFailure } from "@dotfiles/shared/src/files.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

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

/** The declaration is not one entry that can be added to what is there. */
class FstabEntryRefused extends TaggedError("FstabEntryRefused")<{
  message: string;
}> {}

/** A mount point that exists, even one whose stat fails (stale mount), is already prepared. */
export const mountDirOutcome = (
  made: Result<unknown, FileFailure>,
): Result<void, FileFailure> =>
  made.isOk() ||
  (made.error._tag === "FileUnusable" && made.error.code === "EEXIST")
    ? Result.ok()
    : Result.err(made.error);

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

const read = (path: string) =>
  Result.tryPromise({
    try: () => Bun.file(path).text(),
    catch: fileFailure(path),
  });

async function installFstabEntry(): Promise<
  Result<void, FileFailure | FstabEntryRefused>
> {
  const declaration = await read(join(import.meta.dir, "gdrive.fstab"));
  if (declaration.isErr()) return Result.err(declaration.error);
  const declared = declaration.value
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("#"));
  if (declared === undefined)
    return Result.err(
      new FstabEntryRefused({
        message: "config/wsl/gdrive.fstab has no active entry",
      }),
    );
  const current = await read(FSTAB);
  if (current.isErr()) return Result.err(current.error);
  const update = ensureFstabEntry(current.value, declared);
  if (update.conflict !== undefined)
    return Result.err(new FstabEntryRefused({ message: update.conflict }));
  if (!update.changed) {
    process.stdout.write(`current: ${FSTAB} already declares ${declared}\n`);
    return Result.ok();
  }
  const temp = join(dirname(FSTAB), `.fstab.dotfiles-${randomUUID()}`);
  const written = await Result.tryPromise({
    try: async () => {
      const { mode } = await stat(FSTAB);
      await Bun.write(temp, update.content);
      await chmod(temp, mode & 0o777);
      await rename(temp, FSTAB);
    },
    catch: fileFailure(FSTAB),
  });
  if (written.isErr()) return Result.err(written.error);
  process.stdout.write(`updated: ${FSTAB} with ${declared}\n`);
  return Result.ok();
}

async function main(): Promise<
  Result<number, FileFailure | FstabEntryRefused>
> {
  if (process.getuid?.() !== 0) {
    const elevated = Bun.spawn(
      ["sudo", "-n", process.execPath, import.meta.path],
      { stdout: "inherit", stderr: "inherit", timeout: 20_000 },
    );
    return Result.ok(await elevated.exited);
  }
  const dir = "/mnt/g";
  const prepared = mountDirOutcome(
    await Result.tryPromise({
      try: () => mkdir(dir, { recursive: true }),
      catch: fileFailure(dir),
    }),
  );
  if (prepared.isErr()) return Result.err(prepared.error);
  return (await installFstabEntry()).map(() => 0);
}

if (import.meta.main) await entry(main);
