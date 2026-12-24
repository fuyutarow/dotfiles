// UserPromptSubmit reminder for Claude Code: carry the configured Japanese reply preference
// into each prompt as additional context. Errors fail open so a broken settings file cannot stop
// prompt submission. Zero external dependencies; preserve the former onPrompt wire behavior.

import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { leave } from "@dotfiles/shared/src/leave.ts";
import { hookJson, hookStderr } from "#root/lib.ts";
import { parseJson, strAt } from "#root/narrow.ts";
import { jsonOf, z } from "#root/zod.ts";

const CONTEXT =
  "返答は途中経過の報告も含めてすべて日本語で書く（コード・識別子・引用はそのまま）。作業者の英語出力は訳してから示す。";
const Payload = z.looseObject({
  session_id: z.string().optional(),
  cwd: z.string().min(1).optional(),
  hook_event_name: z.enum(["UserPromptSubmit", "Stop"]).optional(),
  prompt: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
  last_assistant_message: z.string().optional(),
});
const BUDGET_MS = 3_000;
const started = performance.now();
const timer = setTimeout(() => {
  hookStderr("3 s budget exceeded; fail open");
  void leave(0);
}, BUDGET_MS);

class ReminderSkipped extends TaggedError("ReminderSkipped")<{
  message: string;
}> {}

const skipped = (message: string) =>
  Result.err(new ReminderSkipped({ message }));

const attempt = await Result.tryPromise({
  try: async () => {
    const parsed = jsonOf(Payload).safeParse(await Bun.stdin.text());
    if (!parsed.success) return skipped("invalid hook payload; fail open");
    if (
      parsed.data.hook_event_name !== undefined &&
      parsed.data.hook_event_name !== "UserPromptSubmit"
    )
      return skipped("wrong hook event; fail open");
    const home = process.env["HOME"] ?? homedir();
    const settings = parseJson(
      await readFile(join(home, ".claude", "settings.json"), "utf8"),
    );
    if (settings === undefined)
      return skipped("malformed ~/.claude/settings.json");
    return Result.ok(strAt(settings, "language") === "japanese");
  },
  catch: (cause) => new ReminderSkipped({ message: errorMessage(cause) }),
});
const result = attempt.andThen((wanted) => wanted);
clearTimeout(timer);
if (result.isErr()) {
  hookStderr(result.error.message.replaceAll(/\s+/gu, " "));
} else if (performance.now() - started >= BUDGET_MS) {
  hookStderr("3 s budget exceeded; fail open");
} else if (result.value) {
  process.stdout.write(
    `${hookJson({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: CONTEXT } })}\n`,
  );
}
process.exitCode = 0;
