import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { hookJson, hookStderr } from "#hooks/lib.ts";
import { at, parseJson, strAt } from "@dotfiles/hooks/narrow.ts";
import {
  checkReply,
  requiredReplyLanguage,
} from "@dotfiles/hooks/reply-rules.ts";

// Codex Stop hook: run the shared reply rules (agents/hooks/reply-rules.ts) over the final reply.
// Safety: fail open on a malformed payload; an unreadable language policy only turns the language
// rule off. Only a broken rule blocks.
function stderrLine(reason: string): void {
  hookStderr(`enforce-reply-rules: ${reason.replaceAll(/\s+/gu, " ")}\n`);
}

async function main(): Promise<number> {
  const payload = parseJson(await Bun.stdin.text());
  if (payload === undefined) {
    stderrLine("check failed open: malformed hook payload");
    return 0;
  }
  if (at(payload, "stop_hook_active") === true) return 0;
  const text = strAt(payload, "last_assistant_message");
  if (text === undefined) return 0;

  const policy = await requiredReplyLanguage("codex");
  if (policy.isErr()) stderrLine(`language rule off: ${policy.error.message}`);
  const language = policy.unwrapOr(undefined);

  const verdict = checkReply({ text, language });
  if (verdict.reason !== undefined)
    process.stdout.write(
      `${hookJson({ decision: "block", reason: verdict.reason })}\n`,
    );
  return 0;
}

class ReplyUnchecked extends TaggedError("ReplyUnchecked")<{
  message: string;
}> {}

if (import.meta.main) {
  // Not `entry`: a check that breaks lets the reply through.
  const result = await Result.tryPromise({
    try: main,
    catch: (cause) => new ReplyUnchecked({ message: errorMessage(cause) }),
  });
  if (result.isErr()) {
    stderrLine(`check failed open: ${result.error.message}`);
    process.exitCode = 0;
  } else {
    process.exitCode = result.value;
  }
}
