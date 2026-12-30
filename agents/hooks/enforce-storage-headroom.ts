// PreToolUse transport adapter for Claude Code and Codex.
// FAIL CLOSED on runtime errors (run.sh --fail-closed); policy lives in tools/storage-headroom.
import { join } from "node:path";
import { decide } from "@dotfiles/storage-headroom/src/decision.ts";
import { memoryShortage } from "@dotfiles/storage-headroom/src/memory.ts";
import {
  isReadOnlyBash,
  requestGuestRecovery,
} from "@dotfiles/shared/src/storage-headroom.ts";
import { strAt } from "@dotfiles/shared/src/narrow.ts";
import { decidePre, hookJson, hookStderr, readStdinJson } from "#root/lib.ts";

const CONFIG_PATH =
  process.env["STORAGE_HEADROOM_CONFIG"] ??
  join(import.meta.dir, "storage-headroom.toml");

async function main(): Promise<void> {
  const payload = readStdinJson();
  if (payload === undefined) {
    hookStderr("storage-headroom: invalid JSON payload\n");
    process.exitCode = 1;
    return;
  }
  // Guest / and /tmp recover without a human or a tool permission: the pressure check runs on every
  // call, whatever the verdict, and only queues the declared systemd unit. Best effort: it can
  // never change the verdict; the unit's timer covers a hook that is not called.
  await Promise.try(() => requestGuestRecovery(CONFIG_PATH)).then(
    () => {},
    () => {},
  );
  const shortage = await memoryShortage(strAt(payload, "session_id"));
  // Read-only Bash (no file output, every chained command read-only) passes below the deny line.
  const command = strAt(payload, "tool_input", "command");
  if (
    strAt(payload, "tool_name") === "Bash" &&
    command !== undefined &&
    isReadOnlyBash(command, strAt(payload, "cwd") ?? process.cwd())
  ) {
    tell(shortage);
    return;
  }
  const verdict = await decide(payload, shortage);
  if (verdict.decision !== "warn" && verdict.reason !== undefined) {
    decidePre(
      verdict.decision,
      verdict.reason,
      verdict.decision === "deny" && verdict.additionalContext !== undefined
        ? { additionalContext: verdict.additionalContext }
        : {},
    );
    return;
  }
  tell(
    verdict.decision === "warn" ? verdict.additionalContext : undefined,
    shortage,
  );
}

/** Says something to the session beside the call that goes on. */
function tell(...said: (string | undefined)[]): void {
  const additionalContext = said
    .filter((line) => line !== undefined)
    .join("\n");
  if (additionalContext === "") return;
  process.stdout.write(
    `${hookJson({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } })}\n`,
  );
}

if (import.meta.main) await main();
