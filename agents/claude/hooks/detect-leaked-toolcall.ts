import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { hookMessage, hookStderr } from "#hooks/lib.ts";
// Stop hook — "leaked tool-call" early-warning.
//
// Detects the Opus-4.x serialization regression where a tool call is emitted as PLAIN
// TEXT (a stray "court"/"count" token then a raw invoke tag) instead of a structured
// call, so nothing executes and the transcript is now poisoned (the model imitates the
// broken XML on later turns = self-poisoning).
//
// DETECTS and ALERTS only. Never exit 2: feeding "you leaked a tool call" back into an
// already-poisoned context makes it worse. The fix is human: Esc Esc -> /rewind.
//
// Precision (avoids firing when a turn merely DISCUSSES this bug):
//   1. TURN-SCOPED   — only this turn's assistant text (lib.turnText).
//   2. CODE-STRIPPED — fences + inline spans removed first; a real leak is RAW text,
//                      mentions of the tags live in code spans.
// FAIL OPEN: any error -> exit 0 (never break a turn).

import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, writeFile } from "node:fs/promises";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { strAt } from "@dotfiles/hooks/narrow.ts";
import { readStdinJson, stripCode, turnTextTail } from "#hooks/lib.ts";

class NotificationUnsent extends TaggedError("NotificationUnsent")<{
  message: string;
}> {}

class ReplyUnchecked extends TaggedError("ReplyUnchecked")<{
  message: string;
}> {}

async function main(): Promise<void> {
  const payload = readStdinJson();
  const transcript = strAt(payload, "transcript_path");
  if (transcript === undefined || transcript === "") return;

  const turn = await turnTextTail(transcript);
  if (turn === "") return;

  const stripped = stripCode(turn);
  if (!/<(antml:)?invoke name=|<(antml:)?function_calls/u.test(stripped))
    return;

  const log = `${process.env["HOME"] ?? ""}/.claude/leaked-toolcall.log`;
  const logged = await Result.tryPromise({
    try: async () => {
      await appendFile(
        log,
        `${Temporal.Now.instant().toString({ fractionalSecondDigits: 3 })}  leaked-toolcall  ${transcript}\n`,
      );
    },
    catch: fileFailure(log),
  });
  // The bell below still rings without a log line; the lost line is reported.
  if (logged.isErr()) hookStderr(logged.error.message);

  if (
    process.env["CLAUDE_HOOK_QUIET"] !== undefined &&
    process.env["CLAUDE_HOOK_QUIET"] !== ""
  )
    return; // tests: skip bell + desktop notification
  await Result.tryPromise({
    try: async () => {
      await writeFile("/dev/tty", "\u0007");
    },
    catch: fileFailure("/dev/tty"),
  }); // terminal bell (best-effort; no tty is usual for a hook, so nothing is said)
  const msg = hookMessage("tool-call が漏れました — Esc Esc で /rewind を");
  await Result.tryPromise({
    try: async () => {
      if (process.platform === "darwin") {
        await once(
          spawn(
            "osascript",
            ["-e", `display notification "${msg}" with title "Claude Code"`],
            {
              stdio: "ignore",
            },
          ),
          "close",
        );
      } else {
        // Linux / WSL2
        await once(
          spawn("notify-send", ["Claude Code", msg], { stdio: "ignore" }),
          "close",
        );
      }
    },
    catch: (cause) => new NotificationUnsent({ message: errorMessage(cause) }),
  }); // best-effort: the bell already rang
}

const checked = await Result.tryPromise({
  try: main,
  catch: (cause) => new ReplyUnchecked({ message: errorMessage(cause) }),
});
if (checked.isErr()) hookStderr(checked.error.message); // FAIL OPEN
process.exitCode = 0;
