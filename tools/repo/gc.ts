// `mise run gc`: the one thing a person types to get disk space now. The same cleaning runs unasked: finished workspaces every
// night (ws-gc.timer), the rest whenever the drive is short (guest-capacity-recover). What a file must be to go is decided there.
import { readdir, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { run } from "@dotfiles/shared/src/program.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { hasSystemd, systemctl } from "@dotfiles/shared/src/service-manager.ts";

const GIB = 1024 ** 3;
/** disk-reclaim stops the graveyard after two minutes by itself; the other two targets take seconds. */
const CLEAN_MS_MAX = 300_000;

export type Parts = {
  /** Bytes free on the drive of the home folder. */
  free: () => Promise<number>;
  /** Starts the nightly collection; the reason when it did not start. */
  collect: () => Promise<string | undefined>;
  /** Empties what may go at once; the reason when something was left. */
  clean: () => Promise<string | undefined>;
  /** Workspaces that stand, by repository. */
  workspaces: () => Promise<{ repository: string; count: number }[]>;
  say: (line: string) => void;
};

export async function gc(parts: Parts): Promise<number> {
  const before = await parts.free();
  const notCollected = await parts.collect();
  parts.say("cleaning; this takes up to five minutes and may be stopped");
  const left = await parts.clean();
  const now = await parts.free();
  parts.say(
    `free: ${(before / GIB).toFixed(1)} -> ${(now / GIB).toFixed(1)} GiB`,
  );
  const standing = (await parts.workspaces())
    .filter(({ count }) => count > 0)
    .toSorted((a, b) => b.count - a.count)
    .slice(0, 4)
    .map(({ repository, count }) => `${repository} ${count}`);
  if (notCollected === undefined)
    parts.say(
      `finished workspaces: being collected; it goes on when this terminal closes (journalctl --user -u ws-gc)${standing.length === 0 ? "" : `; standing now: ${standing.join(", ")}`}`,
    );
  else parts.say(`finished workspaces: NOT collected: ${notCollected}`);
  if (left !== undefined) parts.say(`left for the next run: ${left}`);
  return notCollected === undefined ? 0 : 1;
}

const real: Parts = {
  free: async () => {
    const drive = await statfs(homedir());
    return drive.bavail * drive.bsize;
  },
  collect: async () => {
    if (!(await hasSystemd())) {
      const collected = await run(
        [process.execPath, join(REPO_ROOT, "tools/repo/ws-gc-log.ts")],
        { timeoutMs: 90 * 60_000 },
      );
      return collected.isErr() ? collected.error.message : undefined;
    }
    // A collection that already runs goes on; systemd never starts a second one.
    const started = await systemctl(["start", "--no-block", "ws-gc.service"]);
    return started.code === 0 ? undefined : started.out;
  },
  clean: async () => {
    const cleaned = await run(
      [
        process.execPath,
        join(REPO_ROOT, "tools/disk-reclaim/src/reclaim.ts"),
        "run",
        "tmpfs",
        "rip-expire",
        "clean",
        "--yes",
        "--no-progress",
      ],
      { timeoutMs: CLEAN_MS_MAX },
    );
    return cleaned.isErr()
      ? `${cleaned.error.message.trim().split("\n").at(-1)} (disk-reclaim receipts --last 1)`
      : undefined;
  },
  workspaces: async () => {
    const parents = [homedir(), join(homedir(), "Workspace")];
    const names = await Promise.all(
      parents.map(async (parent) => {
        const listed = await Result.tryPromise({
          try: () => readdir(parent),
          catch: fileFailure(parent),
        });
        return listed
          .unwrapOr([])
          .filter((name) => name.endsWith(".ws"))
          .map((name) => join(parent, name));
      }),
    );
    return Promise.all(
      names.flat().map(async (path) => ({
        repository: path.slice(path.lastIndexOf("/") + 1, -".ws".length),
        count: (await readdir(path)).length,
      })),
    );
  },
  say: (line) => {
    process.stdout.write(`${line}\n`);
  },
};

if (import.meta.main) process.exitCode = await gc(real);
