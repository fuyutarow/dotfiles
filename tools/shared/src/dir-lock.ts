// A cross-process, cross-session lock that works the same on Linux and macOS (no flock(1) there):
// whoever creates the lock DIRECTORY owns it, and writes who it is inside it. A holder whose pid
// is gone (same host) left a stale lock, which the next caller takes over — a crash never wedges
// it. A busy lock is waited for, not refused. Zero-dep (node: + the committed bundle).

import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { jsonOf, z } from "#src/zod.ts";
import { Result, TaggedError, errorMessage } from "#src/result.ts";
import { fileFailure } from "#src/files.ts";

const HolderSchema = z.looseObject({
  pid: z.number().int(),
  host: z.string(),
  what: z.string(),
  since: z.string(),
});
export type Holder = z.output<typeof HolderSchema>;

const ownerFile = (lock: string): string => join(lock, "owner.json");

class ProbeRefused extends TaggedError("ProbeRefused")<{
  code: string;
  message: string;
}> {}

const readOwner = (lock: string) =>
  Result.try({
    try: () => readFileSync(ownerFile(lock), "utf8"),
    catch: fileFailure(ownerFile(lock)),
  });

/** The holder recorded in `lock`, or undefined (none, unusable, or still being written). */
export function holderOf(lock: string): Holder | undefined {
  const text = readOwner(lock);
  if (text.isErr()) return undefined;
  const parsed = jsonOf(HolderSchema).safeParse(text.value);
  return parsed.success ? parsed.data : undefined;
}

/** Is `pid` a live process on this host? Signal 0 probes without signalling; EPERM = alive. */
export function pidAlive(pid: number): boolean {
  const probe = Result.try({
    try: () => process.kill(pid, 0),
    catch: (cause: unknown) =>
      new ProbeRefused({
        code: z.object({ code: z.string() }).safeParse(cause).data?.code ?? "",
        message: errorMessage(cause),
      }),
  });
  return probe.isOk() || probe.error.code === "EPERM";
}

/** A lock whose holder is dead (same host), or that has had no holder for `graceMs`; never one whose holder cannot be read. */
export function isStale(lock: string, host: string, graceMs: number): boolean {
  const holder = holderOf(lock);
  if (holder !== undefined)
    return holder.host === host && !pidAlive(holder.pid);
  const owner = readOwner(lock);
  if (owner.isErr() && owner.error._tag === "FileUnusable") return false;
  const stat = Result.try({
    try: () => statSync(lock),
    catch: fileFailure(lock),
  });
  return (
    stat.isOk() &&
    Temporal.Now.instant().epochMilliseconds - stat.value.mtimeMs > graceMs
  );
}

/** Another holds the lock; undefined when it could not be read who. */
export class LockHeld extends TaggedError("LockHeld")<{
  holder: Holder | undefined;
  message: string;
}> {}

/** Releases the lock. */
export type Acquired = Result<() => void, LockHeld>;

/** One atomic attempt: take the lock (taking over a stale one), or report who holds it. */
export function tryAcquire(
  lock: string,
  me: Holder,
  graceMs = 10_000,
): Acquired {
  mkdirSync(dirname(lock), { recursive: true });
  if (isStale(lock, me.host, graceMs))
    rmSync(lock, { recursive: true, force: true });
  const made = Result.try({
    try: () => {
      mkdirSync(lock, { mode: 0o700 });
    },
    catch: fileFailure(lock),
  });
  if (made.isErr())
    return Result.err(
      new LockHeld({ holder: holderOf(lock), message: made.error.message }),
    );
  writeFileSync(ownerFile(lock), `${JSON.stringify(me)}\n`, { mode: 0o600 });
  return Result.ok(() => {
    if (holderOf(lock)?.pid === me.pid)
      rmSync(lock, { recursive: true, force: true });
  });
}

export type WaitOptions = {
  waitMs?: number;
  pollMs?: number;
  graceMs?: number;
  onWait?: (holder: Holder | undefined) => void;
};
export type WaitResult = (() => void) | Holder | undefined;

/** Queue behind a live holder, retrying stale takeover until acquired or the wait expires. */
export async function acquire(
  lock: string,
  me: Holder,
  options: WaitOptions = {},
): Promise<WaitResult> {
  const waitMs = options.waitMs ?? 900_000;
  const pollMs = options.pollMs ?? 2_000;
  // The monotonic clock that callers measure the wait with: a wall clock in whole milliseconds
  // gave up to a millisecond early.
  const deadline = performance.now() + waitMs;
  let notified = false;
  for (;;) {
    const result = tryAcquire(lock, me, options.graceMs);
    if (result.isOk()) return result.value;
    if (performance.now() >= deadline) return result.error.holder;
    if (!notified) {
      options.onWait?.(result.error.holder);
      notified = true;
    }
    await Bun.sleep(pollMs);
  }
}
