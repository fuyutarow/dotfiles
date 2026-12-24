// The WSL interop socket of the owner's interactive desktop session, for ONE Windows program.
//
// WHY. Windows desktops and clipboards are per Windows session. A shell that keeps the WSL_INTEROP it
// inherited at start (a long-lived herdr pane) points at a socket that may be dead or serve session 0;
// explorer.exe started through it opens nothing on the owner's desktop, silently. The choice of socket
// is tools/repo/wsl-interop-session.ts's job (liveness + SessionId == explorer.exe's, cached); this file
// only runs it and reads its stdout. It never touches process.env: the caller puts the socket in the
// env of the single spawn that needs it.
//
// Shared by smart-open (explorer.exe) and smart-copy (clip.exe); each names its own test-seam
// variable and passes its value to repoHelperCommand.
// Tests: tools/smart-open/tests/desktop-interop.test.ts.
import { Result, TaggedError } from "#src/result.ts";
import { REPO_ROOT } from "#src/repo-root.ts";
import { join } from "node:path";
import { run } from "#src/program.ts";

/** No socket leads to the owner's desktop session. */
export class NoDesktopSocket extends TaggedError("NoDesktopSocket")<{
  message: string;
}> {}

const refuse = (message: string) =>
  Result.err(new NoDesktopSocket({ message }));

/** The helper's own budget is 12 s (tools/repo/wsl-interop-session.ts BUDGET_MS); this is the outer cut. */
export const HELPER_MS = 15_000;

const REPO_HELPER = join(REPO_ROOT, "tools/repo/wsl-interop-session.ts");

export type Interop = Result<string, NoDesktopSocket>;

/**
 * The command that prints the socket. `override` (words split on spaces) replaces it — a test seam
 * each caller names for itself, so no test depends on this machine's Windows side.
 */
export function repoHelperCommand(override: string | undefined): string[] {
  if (override !== undefined && override !== "") return override.split(" ");
  return [process.execPath, REPO_HELPER];
}

/** Run the helper; a socket on success, the reason otherwise. Never throws. */
export async function desktopInterop(
  command: string[],
  ms = HELPER_MS,
): Promise<Interop> {
  const [program = "", ...args] = command;
  const ran = await run([program, ...args], { timeoutMs: ms });
  const ended = ran.match<
    { stdout: string; stderr: string; exitCode: number | null } | string
  >({
    ok: (printed) => ({ ...printed, exitCode: 0 }),
    err: (error) => {
      if (error._tag === "ProgramFailed") return error;
      return error._tag === "ProgramTimedOut"
        ? error.message
        : `cannot run ${program}: ${error.message}`;
    },
  });
  if (typeof ended === "string") return refuse(ended);
  const { stdout, stderr, exitCode: code } = ended;
  const socket = stdout.trim().split("\n").at(-1) ?? "";
  if (code === 0 && socket !== "") return Result.ok(socket);
  const said = stderr.trim().split("\n").at(-1) ?? "";
  if (said !== "") return refuse(said.replace(/^wsl-interop-session: /u, ""));
  if (code === 0) return refuse("the helper printed no socket");
  return refuse(`the helper exited ${code}`);
}
