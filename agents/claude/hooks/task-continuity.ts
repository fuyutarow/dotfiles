/** claude adapter; continuation semantics remain in the continuity skill. Fail open. */
import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { handleCompactHook } from "@dotfiles/skill-continuing-long-running-tasks/scripts/compact-hook";
import { hookJson, hookStderr, readBoundedStdinJson } from "#hooks/lib.ts";
import { parseJson } from "@dotfiles/hooks/narrow.ts";

class CompactHookSkipped extends TaggedError("CompactHookSkipped")<{
  message: string;
}> {}

const ran = await Result.tryPromise({
  try: async () => {
    const output = await handleCompactHook(
      "claude",
      await readBoundedStdinJson(),
    );
    if (output !== undefined)
      process.stdout.write(`${hookJson(parseJson(output))}\n`);
  },
  catch: (cause) => new CompactHookSkipped({ message: errorMessage(cause) }),
});
// Fail open: a compaction is never held by the reminder; the reason is said.
if (ran.isErr()) hookStderr(ran.error.message);
