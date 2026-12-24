import { exists } from "#src/files.ts";
import { run } from "#src/program.ts";

/** What a service manager said: its exit code and all it printed; for one that did not answer, why. */
export type Answer = { code: number; out: string };
export type Ask = (args: string[]) => Promise<Answer>;

const NO_ANSWER = 124;

// A nonzero exit is an answer here: `is-active` and `print` say "no" by it.
const ask =
  (...program: [string, ...string[]]): Ask =>
  async (args) =>
    (await run([...program, ...args], { timeoutMs: 10_000 })).match({
      ok: ({ stdout, stderr }) => ({
        code: 0,
        out: `${stdout}${stderr}`.trim(),
      }),
      err: (failure) =>
        failure._tag === "ProgramFailed" && failure.exitCode !== null
          ? {
              code: failure.exitCode,
              out: `${failure.stdout}${failure.stderr}`.trim(),
            }
          : { code: NO_ANSWER, out: failure.message },
    });

export const systemctl: Ask = ask("systemctl", "--user");
export const launchctl: Ask = ask("launchctl");

export const hasSystemd = async (): Promise<boolean> =>
  Bun.which("systemctl") !== null && (await exists("/run/systemd/system"));
