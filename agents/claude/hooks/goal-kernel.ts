/** claude protocol adapter; semantics remain in agents/goal-kernel. */
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { jsonText } from "@dotfiles/hooks/zod.ts";
import { processHookEvent } from "@dotfiles/goal-kernel/kernel.ts";
import { hookJson, hookStderr } from "#hooks/lib.ts";
import { parseJson } from "@dotfiles/hooks/narrow.ts";

class EventUnprocessed extends TaggedError("EventUnprocessed")<{
  message: string;
}> {}

class HookInputUnread extends TaggedError("HookInputUnread")<{
  message: string;
}> {}

async function main(): Promise<void> {
  const input = await Result.tryPromise({
    try: async () => {
      const chunks: Buffer[] = [];
      const source: AsyncIterable<Buffer | string> = process.stdin;
      for await (const chunk of source) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString("utf8");
    },
    catch: (cause) => new HookInputUnread({ message: errorMessage(cause) }),
  });
  const parsed = input.isOk() ? jsonText.safeParse(input.value) : undefined;
  if (input.isErr() || parsed?.success !== true) {
    const reason = input.isOk()
      ? (parsed?.error?.issues.map((issue) => issue.message).join("; ") ?? "")
      : input.error.message;
    hookStderr(`goal-kernel: malformed hook JSON: ${reason}`);
    process.exitCode = 1;
    return;
  }
  const processed = await Result.tryPromise({
    try: () => processHookEvent("claude", parsed.data),
    catch: (cause) => new EventUnprocessed({ message: errorMessage(cause) }),
  });
  if (processed.isErr()) {
    hookStderr(`goal-kernel: ${processed.error.message}`);
    process.exitCode = 1;
    return;
  }
  const result = processed.value;
  if (result.stdout !== "")
    process.stdout.write(`${hookJson(parseJson(result.stdout))}\n`);
  if (result.stderr !== "") hookStderr(result.stderr);
  process.exitCode = result.exit_code;
}
await main();
