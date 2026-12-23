import { errorMessage, Result } from "@dotfiles/shared/src/result.ts";
import { resolve } from "node:path";
import { cli } from "cleye";
import { jsonText } from "@dotfiles/hooks/zod.ts";
import { checkTrace } from "#root/trace.ts";

async function main(): Promise<void> {
  const parsed = cli(
    {
      name: "research-section-trace",
      parameters: ["<trace>"],
      strictFlags: true,
    },
    undefined,
    Bun.argv.slice(2),
  );
  if (parsed._.length !== 1) {
    process.stderr.write(
      "FATAL: research-section-trace accepts exactly one trace path\n",
    );
    process.exitCode = 2;
    return;
  }
  const traceText = await Result.tryPromise({
    try: () => Bun.file(resolve(parsed._.trace)).text(),
    catch: (e: unknown) => e,
  });
  if (traceText.isErr()) {
    process.stderr.write(
      `FATAL: trace is unreadable JSON: ${errorMessage(traceText.error)}\n`,
    );
    process.exitCode = 2;
    return;
  }
  const parsedTrace = jsonText.safeParse(traceText.value);
  if (!parsedTrace.success) {
    process.stderr.write(
      `FATAL: trace is unreadable JSON: ${parsedTrace.error.issues[0]?.message ?? "invalid JSON"}\n`,
    );
    process.exitCode = 2;
    return;
  }
  const result = checkTrace(parsedTrace.data);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}
if (import.meta.main) {
  await main().catch((error: unknown) => {
    process.stderr.write(
      `FATAL: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  });
}
