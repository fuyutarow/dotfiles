// Consumer: flock's foreground child. Retain inherited lock descriptors until systemd
// has stopped every descendant, including processes that outlive the direct command.
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { readFile } from "node:fs/promises";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

// A stop that is not yet proven complete: the controller prints it and retries.
class ScopeCleanupUnconfirmed extends TaggedError("ScopeCleanupUnconfirmed")<{
  message: string;
}> {}
// The controller could not launch or wait for the command it owns.
class ScopeControllerFailed extends TaggedError("ScopeControllerFailed")<{
  message: string;
}> {}

async function main(): Promise<Result<number, ScopeControllerFailed>> {
  const payload = jsonOf(
    z.object({ argv: z.array(z.string()).min(1), scope: z.string() }),
  ).safeParse(process.env["AGENT_RESOURCE_SCOPE_LAUNCH"]);
  if (!payload.success)
    return Result.err(
      new ScopeControllerFailed({ message: "invalid scope launch payload" }),
    );
  const { scope, argv } = payload.data;
  let cgroup: string | undefined;
  const stop = async (): Promise<
    Result<undefined, ScopeCleanupUnconfirmed>
  > => {
    // Remember the cgroup before stop/collection can clear ControlGroup. systemd
    // can finish a failed stop while an uninterruptible descendant still exists.
    const inspect = Bun.spawn(
      [
        "systemctl",
        "--user",
        "show",
        scope,
        "--property=ControlGroup",
        "--value",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 5000 },
    );
    const [group, inspectionError, inspected] = await Promise.all([
      inspect.stdout.text(),
      inspect.stderr.text(),
      inspect.exited,
    ]);
    if (inspected !== 0 && !/not loaded|not found/iu.test(inspectionError))
      return Result.err(
        new ScopeCleanupUnconfirmed({ message: inspectionError }),
      );
    if (group.trim() !== "") {
      if (!group.trim().startsWith("/") || group.includes(".."))
        return Result.err(
          new ScopeCleanupUnconfirmed({
            message: "invalid scope ControlGroup",
          }),
        );
      cgroup = `/sys/fs/cgroup${group.trim()}/cgroup.events`;
    }
    const child = Bun.spawn(["systemctl", "--user", "stop", scope], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45000,
    });
    const [, stderr, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    if (code !== 0 && !/not loaded|not found/iu.test(stderr))
      return Result.err(new ScopeCleanupUnconfirmed({ message: stderr }));
    if (cgroup === undefined) return Result.ok(undefined);
    const eventsPath = cgroup;
    const events = await Result.tryPromise({
      try: () => readFile(eventsPath, "utf8"),
      catch: fileFailure(eventsPath),
    });
    if (events.isErr())
      return events.error._tag === "FileAbsent"
        ? Result.ok(undefined)
        : Result.err(
            new ScopeCleanupUnconfirmed({ message: events.error.message }),
          );
    if (!/^populated 0$/mu.test(events.value))
      return Result.err(
        new ScopeCleanupUnconfirmed({
          message: `scope cgroup still populated: ${cgroup}`,
        }),
      );
    return Result.ok(undefined);
  };
  const stopUntilEnded = async () => {
    // A timed-out/failed stop does not prove that descendants have exited (for
    // example a task in D state). Keep flock's descriptors and retry fail closed.
    for (;;) {
      const stopped = (
        await Result.tryPromise({
          try: stop,
          catch: (cause) =>
            new ScopeCleanupUnconfirmed({ message: errorMessage(cause) }),
        })
      ).andThen((value) => value);
      if (stopped.isOk()) return;
      // "Error: " is the prefix String() gave this text before; the printed bytes are unchanged.
      process.stderr.write(
        `HOLD scope=${scope} cleanup unconfirmed; retaining slots: Error: ${stopped.error.message}\n`,
      );
      await Bun.sleep(1000);
    }
  };
  let stopping: ReturnType<typeof stopUntilEnded> | undefined;
  const interrupt = () => {
    stopping ??= stopUntilEnded();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const result = await Result.tryPromise({
    try: async () => {
      // bounded: systemd owns the command's RuntimeMaxSec and cleanup timeout.
      const child = Bun.spawn(argv, {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      return child.exited;
    },
    catch: (cause) =>
      new ScopeControllerFailed({ message: errorMessage(cause) }),
  });
  await stopping;
  // Recheck after launch exits even if an earlier interrupt found no scope yet.
  await stopUntilEnded();
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  return result;
}
// Not `entry`: the launcher reads 70 as a scope that may still run.
const result = (
  await Result.tryPromise({
    try: main,
    catch: (cause) =>
      new ScopeControllerFailed({ message: errorMessage(cause) }),
  })
).andThen((value) => value);
// exitCode, not process.exit: exit would cut stdout past the pipe buffer. No handle outlives main.
result.match({
  ok: (code) => {
    process.exitCode = code;
  },
  err: (error) => {
    // "Error: " is the prefix String() gave this text before; the printed bytes are unchanged.
    process.stderr.write(`ERROR scope cleanup: Error: ${error.message}\n`);
    process.exitCode = 70;
  },
});
