import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";

export type JjResult = { ok: boolean; stdout: string; stderr: string };

/** jj is not installed, or could not be started. */
class JjNotRun extends TaggedError("JjNotRun")<{ message: string }> {}

/** Run `jj` with an explicit argv. Never inherits a cwd: every call names its repo with -R. */
export function jj(args: string[], cwd = "/"): JjResult {
  const result = Result.try({
    try: () =>
      Bun.spawnSync(["jj", "--color=never", "--no-pager", ...args], {
        cwd,
        stdin: "ignore",
        timeout: 120_000,
      }),
    catch: (cause: unknown) => new JjNotRun({ message: errorMessage(cause) }),
  });
  return result.match({
    ok: (run) => ({
      ok: run.exitCode === 0,
      stdout: run.stdout.toString(),
      stderr: run.stderr.toString(),
    }),
    err: (error) => ({
      ok: false,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    }),
  });
}
