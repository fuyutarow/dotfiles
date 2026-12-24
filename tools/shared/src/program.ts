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

/** It did not end in time and was killed. What it had printed until then is kept. */
export class ProgramTimedOut extends TaggedError("ProgramTimedOut")<{
  program: string;
  timeoutMs: number;
  stdout: string;
  stderr: string;
  message: string;
}> {}

export type ProgramFailure =
  | FileAbsent
  | ProgramAbsent
  | ProgramFailed
  | ProgramTimedOut;

async function text(reader: {
  read: () => Promise<{ done: boolean; value?: Uint8Array | undefined }>;
}): Promise<string> {
  const parts: Uint8Array[] = [];
  for (;;) {
    const { value } = await reader.read();
    if (value === undefined) return Buffer.concat(parts).toString("utf8");
    parts.push(value);
  }
}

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
  const outputs = [child.stdout.getReader(), child.stderr.getReader()] as const;
  const late = Promise.withResolvers<"late">();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    // Its own child may still hold the output open, and a read that waits for it would keep our caller from ending.
    for (const reader of outputs) void reader.cancel();
    late.resolve("late");
  }, timeoutMs);
  const printed = Promise.all([text(outputs[0]), text(outputs[1])]);
  const ended = await Promise.race([
    late.promise,
    Promise.all([printed, child.exited]),
  ]);
  clearTimeout(timer);
  const [stdout, stderr] = await printed;
  if (ended === "late")
    return Result.err(
      new ProgramTimedOut({
        program,
        timeoutMs,
        stdout,
        stderr,
        message: `${program} did not end within ${timeoutMs} ms`,
      }),
    );
  if (ended[1] === 0) return Result.ok({ stdout, stderr });
  const signal = child.signalCode === null ? null : String(child.signalCode);
  const how =
    signal === null ? `exited with ${ended[1]}` : `was ended by ${signal}`;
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

export type Ending = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

/**
 * `run` for a caller to whom every exit is an answer. As in a shell, a program that is not there ends with 127 and one stopped
 * at its time limit with 124; `stderr` then says so.
 */
export async function ending(
  argv: readonly string[],
  options: Parameters<typeof run>[1],
): Promise<Ending> {
  const [program = "", ...args] = argv;
  return (await run([program, ...args], options)).match({
    ok: (said) => ({ code: 0, ...said, timedOut: false }),
    err: (failure) => {
      if (failure._tag === "ProgramFailed") {
        const { stdout, stderr } = failure;
        return { code: failure.exitCode ?? 1, stdout, stderr, timedOut: false };
      }
      const timedOut = failure._tag === "ProgramTimedOut";
      return {
        code: timedOut ? 124 : 127,
        stdout: timedOut ? failure.stdout : "",
        stderr: `${timedOut ? failure.stderr : ""}${failure.message}\n`,
        timedOut,
      };
    },
  });
}
