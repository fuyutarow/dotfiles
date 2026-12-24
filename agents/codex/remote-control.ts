// Codex remote control as a DECLARED state: agents/codex/app-server.toml owns the value; this
// module reads it and compares it with the machine. No side effects — the converger
// (codex-remote-control.ts) and the doctor (tools/repo/doctor.ts, codex-remote) both import it.
//
// The machine holds the state in two places, and both can drift independently:
//   persisted  ~/.codex/app-server-daemon/settings.json `remoteControlEnabled` — what the managed
//              daemon is started with next time. ABSENT counts as off: the 0.159.3 self-update
//              restarted the daemon with initial_desired_state=Disabled while the file did not
//              exist (measured 2026-10-01).
//   running    the live daemon's argv carries `--remote-control` (pid from app-server.pid).
//              null = no daemon running, which is not drift: the next start reads `persisted`.
import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { fileFailure, type FileUnusable } from "@dotfiles/shared/src/files.ts";
import { run } from "@dotfiles/shared/src/program.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

const RecordSchema = z.record(z.string(), z.unknown());

export type Live = {
  unread?: string[];
  persisted: boolean;
  running: boolean | null;
  unmanaged?: boolean;
};

const DAEMON_DIR = (home: string) => join(home, ".codex/app-server-daemon");

class DeclarationUnread extends TaggedError("DeclarationUnread")<{
  message: string;
}> {}

/** The declared value; a broken declaration is named (fail closed). */
export async function readDeclared(
  dotfiles: string,
): Promise<Result<boolean, DeclarationUnread>> {
  const path = join(dotfiles, "agents/codex/app-server.toml");
  const read = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      Bun.TOML.parse(await readFile(path, "utf8")),
    catch: (cause) =>
      new DeclarationUnread({ message: `${path}: ${errorMessage(cause)}` }),
  });
  if (read.isErr()) return Result.err(read.error);
  const declared = z
    .object({ remote_control: z.boolean() })
    .safeParse(read.value);
  return declared.success
    ? Result.ok(declared.data.remote_control)
    : Result.err(
        new DeclarationUnread({
          message: `${path}: remote_control must be true or false`,
        }),
      );
}

/** null: no such file, or not JSON. A file that cannot be read is an error, not a missing one. */
async function readJson(
  path: string,
): Promise<Result<Record<string, unknown> | null, FileUnusable>> {
  const r = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  if (r.isErr())
    return r.error._tag === "FileAbsent"
      ? Result.ok(null)
      : Result.err(r.error);
  const parsed = jsonOf(RecordSchema).safeParse(r.value);
  return Result.ok(parsed.success ? parsed.data : null);
}

/** The machine's state; `running` is null when no managed daemon is alive. */
export async function readLive(home: string): Promise<Live> {
  const read = [
    await readJson(join(DAEMON_DIR(home), "settings.json")),
    await readJson(join(DAEMON_DIR(home), "app-server.pid")),
  ] as const;
  const unread = read.flatMap((r) => (r.isErr() ? [r.error.message] : []));
  if (unread.length > 0) return { persisted: false, running: null, unread };
  const [settings, pidFile] = [read[0].unwrapOr(null), read[1].unwrapOr(null)];
  const persisted = settings?.["remoteControlEnabled"] === true;
  const pid = pidFile?.["pid"];
  if (typeof pid !== "number") {
    const all = await run(
      ["ps", "-u", String(process.getuid?.() ?? 0), "-o", "args="],
      { timeoutMs: 10_000 },
    );
    if (all.isErr())
      return { persisted, running: null, unread: [all.error.message] };
    const unmanaged = all.value.stdout
      .split("\n")
      .some(
        (line) =>
          /^(?:\S*\/)?codex(?:\s+-c\s+\S+)*\s+app-server(?:\s|$)/u.test(
            line.trim(),
          ) && !/(?:^|\s)app-server\s+(?:daemon|proxy)(?:\s|$)/u.test(line),
      );
    return { persisted, running: null, unmanaged };
  }
  // `ps -o args=` is the same on Linux and macOS; a dead pid prints nothing and exits 1.
  const own = await run(["ps", "-o", "args=", "-p", String(pid)], {
    timeoutMs: 10_000,
  });
  if (own.isErr() && own.error._tag !== "ProgramFailed")
    return { persisted, running: null, unread: [own.error.message] };
  const args = own.isOk() ? own.value.stdout : "";
  if (!args.includes("app-server")) return { persisted, running: null };
  return {
    persisted,
    running: args.split(/\s+/u).includes("--remote-control"),
  };
}

/** Human-readable drift lines; empty = the machine matches the declaration. */
export function drift(declared: boolean, live: Live): string[] {
  // Nothing is known of a machine whose daemon files cannot be read: it has not converged.
  if (live.unread !== undefined) return [...live.unread];
  const out: string[] = [];
  if (live.persisted !== declared)
    out.push(
      `persisted remoteControlEnabled=${live.persisted}, declared ${declared}`,
    );
  if (live.running !== null && live.running !== declared)
    out.push(
      `running daemon remote control=${live.running}, declared ${declared}`,
    );
  if (live.unmanaged === true)
    out.push(
      "running app-server is unmanaged; its remote-control state cannot be synchronized safely",
    );
  return out;
}
