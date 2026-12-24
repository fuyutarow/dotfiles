import { exists } from "#src/files.ts";
import { ending } from "#src/program.ts";

/** What a service manager said: its exit code and all it printed; for one that did not answer, why. */
export type Answer = { code: number; out: string };
export type Ask = (args: string[]) => Promise<Answer>;

// A nonzero exit is an answer here: `is-active` and `print` say "no" by it.
const ask =
  (...program: string[]): Ask =>
  async (args) => {
    const { code, stdout, stderr } = await ending([...program, ...args], {
      timeoutMs: 10_000,
    });
    return { code, out: `${stdout}${stderr}`.trim() };
  };

export const systemctl: Ask = ask("systemctl", "--user");
export const launchctl: Ask = ask("launchctl");

export const hasSystemd = async (): Promise<boolean> =>
  Bun.which("systemctl") !== null && (await exists("/run/systemd/system"));
