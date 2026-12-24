import { errorMessage, type Result } from "#src/result.ts";

const fatal = (message: string): void => {
  process.stderr.write(`FATAL: ${message}\n`);
  process.exitCode = 2;
};

/**
 * Runs a command's main and ends with what it gives: a number is the exit code, a refusal prints its message and exits 2. So
 * does an exception nobody expected, which must not look like an exit 1 that means "found something".
 */
export async function entry<E extends Error>(
  main: () => Promise<number | void | Result<number | void, E>>,
): Promise<void> {
  await main().then(
    (ended) => {
      if (typeof ended === "number") process.exitCode = ended;
      else
        ended?.match({
          ok: (code) => {
            process.exitCode = code ?? 0;
          },
          err: (refusal) => {
            fatal(refusal.message);
          },
        });
    },
    (cause: unknown) => {
      fatal(errorMessage(cause));
    },
  );
}
