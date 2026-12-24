import { exists, FileAbsent } from "#src/files.ts";
import { errorMessage, Result, TaggedError } from "#src/result.ts";

/** The program is not installed, or not where it was named. */
export class ProgramAbsent extends TaggedError("ProgramAbsent")<{
  program: string;
  message: string;
}> {}

/** It ran and said no: a nonzero exit, or a signal. What it printed is kept. */
export class ProgramFailed extends TaggedError("ProgramFailed")<{
  program: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  message: string;
}> {}

/** It did not end in time and was killed. */
export class ProgramTimedOut extends TaggedError("ProgramTimedOut")<{
  program: string;
  timeoutMs: number;
  message: string;
}> {}

export type ProgramFailure =
  | FileAbsent
  | ProgramAbsent
  | ProgramFailed
  | ProgramTimedOut;

/**
 * Runs a program to its end and collects what it printed. The time limit is required: a program that hangs would hang its
 * caller, and one that leaves a child holding its output is not waited for either.
 */
export async function run(
  argv: readonly [string, ...string[]],
  options: {
    timeoutMs: number;
    cwd?: string;
    env?: Record<string, string | undefined>;
    stdin?: string;
  },
): Promise<Result<{ stdout: string; stderr: string }, ProgramFailure>> {
  const [program] = argv;
  const { timeoutMs, cwd, env, stdin } = options;
  const started = Result.try({
    try: () =>
      Bun.spawn([...argv], {
        ...(cwd === undefined ? {} : { cwd }),
        env: env ?? process.env,
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
      }),
    catch: (cause: unknown) =>
      new ProgramAbsent({ program, message: errorMessage(cause) }),
  });
  if (started.isErr())
    // The same ENOENT stands for a missing program and a missing working folder.
    return cwd !== undefined && !(await exists(cwd))
      ? Result.err(
          new FileAbsent({ path: cwd, message: `no folder at ${cwd}` }),
        )
      : Result.err(started.error);
  const child = started.value;
  const late = Promise.withResolvers<"late">();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    late.resolve("late");
  }, timeoutMs);
  const ended = await Promise.race([
    late.promise,
    Promise.all([child.stdout.text(), child.stderr.text(), child.exited]),
  ]);
  clearTimeout(timer);
  if (ended === "late")
    return Result.err(
      new ProgramTimedOut({
        program,
        timeoutMs,
        message: `${program} did not end within ${timeoutMs} ms`,
      }),
    );
  const [stdout, stderr, exitCode] = ended;
  if (exitCode === 0) return Result.ok({ stdout, stderr });
  const signal = child.signalCode === null ? null : String(child.signalCode);
  const how =
    signal === null ? `exited with ${exitCode}` : `was ended by ${signal}`;
  const why = stderr.trim();
  return Result.err(
    new ProgramFailed({
      program,
      exitCode: child.exitCode,
      signal,
      stdout,
      stderr,
      message: `${program} ${how}${why === "" ? "" : `: ${why}`}`,
    }),
  );
}
