import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { hookJson, hookStderr } from "#hooks/lib.ts";
// Claude Stop hook: select the final assistant message once and run the shared reply rules
// (agents/hooks/reply-rules.ts) over it; a broken rule blocks with one reason naming them all.
// Safety: FAIL OPEN on every hook error (including unreadable/malformed transcripts), with one
// stderr line explaining the failure. A broken check must never trap a session.

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { arr, at, parseJson, str, strAt } from "@dotfiles/hooks/narrow.ts";
import {
  checkReply,
  requiredReplyLanguage,
} from "@dotfiles/hooks/reply-rules.ts";

function stderrLine(reason: string): void {
  hookStderr(`enforce-reply-rules: ${reason.replaceAll(/\s+/gu, " ")}\n`);
}

type DecisionAudit = {
  home: string;
  settings_path: string;
  session_id?: string | undefined;
  transcript_path?: string | undefined;
  stop_hook_active?: boolean;
  language?: string | undefined;
  /** Why the language rule is off, when it is. */
  language_rule_off?: string;
  text_source?: "last_assistant_message" | "transcript";
  message_chars?: number;
  /** The rules' audit fields (the language classifier's outcome, reason and scope). */
  rules?: Readonly<Record<string, string>>;
};

/** The language the reply must be in, or undefined (recorded in audit) when the rule is off. */
async function requiredLanguage(
  audit: DecisionAudit,
): Promise<string | undefined> {
  const settingsFile = Bun.file(audit.settings_path);
  if (!(await settingsFile.exists())) {
    audit.language_rule_off = "missing_settings";
    return undefined;
  }
  const settings = parseJson(await settingsFile.text());
  if (settings === undefined) {
    stderrLine("language rule off: malformed ~/.claude/settings.json");
    audit.language_rule_off = "malformed_settings";
    return undefined;
  }
  const policy = await requiredReplyLanguage("claude");
  if (policy instanceof Error) {
    stderrLine(`language rule off: ${policy.message}`);
    audit.language_rule_off = "policy_error";
    return undefined;
  }
  audit.language = strAt(settings, "language");
  if (audit.language !== policy) {
    audit.language_rule_off = "language_not_japanese";
    return undefined;
  }
  return audit.language;
}

class DecisionUnlogged extends TaggedError("DecisionUnlogged")<{
  message: string;
}> {}

// Metadata only: distinguish loop guards, HOME/settings mismatches, stale input and errors
// without persisting the user's response. Logging is best-effort and never changes a decision.
async function recordDecision(
  audit: DecisionAudit,
  decision: "allow" | "block",
  reason: string,
  error?: string,
): Promise<number> {
  const result = await Result.tryPromise({
    try: async () => {
      const dir = join(audit.home, ".local", "state", "claude-hooks");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await appendFile(
        join(dir, "reply-rules.jsonl"),
        `${JSON.stringify({
          at: Temporal.Now.instant().toString(),
          ...audit,
          hook_path: import.meta.path,
          bun_version: Bun.version,
          cwd: process.cwd(),
          decision,
          reason,
          error,
        })}\n`,
        { mode: 0o600 },
      );
    },
    catch: (cause) => new DecisionUnlogged({ message: errorMessage(cause) }),
  });
  if (result.isErr())
    stderrLine(`decision log failed: ${result.error.message}`);
  return 0;
}

type TranscriptSelection = { text: string; toolInputs: string[] };

function stringValues(value: unknown): string[] {
  const direct = str(value);
  if (direct !== undefined) return [direct];
  if (Array.isArray(value)) return value.flatMap((item) => stringValues(item));
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap((item) => stringValues(item));
}

function hasToolResult(entry: unknown): boolean {
  return (arr(at(entry, "message", "content")) ?? []).some(
    (block) => strAt(block, "type") === "tool_result",
  );
}

function assistantBlocks(
  entry: unknown,
  includeText: boolean,
): TranscriptSelection {
  const textBlocks: string[] = [];
  const toolInputs: string[] = [];
  for (const block of arr(at(entry, "message", "content")) ?? []) {
    const kind = strAt(block, "type");
    if (kind === "tool_use")
      toolInputs.push(...stringValues(at(block, "input")));
    const text = kind === "text" ? strAt(block, "text") : undefined;
    if (includeText && text !== undefined) textBlocks.push(text);
  }
  return { text: textBlocks.join("\n"), toolInputs };
}

async function finalAssistantText(
  transcript: string,
): Promise<TranscriptSelection | Error> {
  const entries: unknown[] = [];
  for (const line of (await readFile(transcript, "utf8")).split("\n")) {
    if (line.trim() === "") continue;
    const entry = parseJson(line);
    if (entry === undefined) return new Error("malformed transcript line");
    entries.push(entry);
  }

  const latestUserTurn = entries.findLastIndex(
    (entry) => strAt(entry, "type") === "user" && !hasToolResult(entry),
  );
  const latestToolResult = entries.findLastIndex(
    (entry, index) => index > latestUserTurn && hasToolResult(entry),
  );
  const after = Math.max(latestUserTurn, latestToolResult);
  const textBlocks: string[] = [];
  const toolInputs: string[] = [];
  for (const [index, entry] of entries.entries()) {
    if (index <= latestUserTurn || strAt(entry, "type") !== "assistant")
      continue;
    const selected = assistantBlocks(entry, index > after);
    textBlocks.push(selected.text);
    toolInputs.push(...selected.toolInputs);
  }
  return {
    text: textBlocks.filter((text) => text !== "").join("\n"),
    toolInputs,
  };
}

function withoutToolInputs(text: string, toolInputs: string[]): string {
  return toolInputs.reduce(
    (remaining, input) =>
      input === "" ? remaining : remaining.replaceAll(input, ""),
    text,
  );
}

async function main(audit: DecisionAudit): Promise<number> {
  const payload = parseJson(await Bun.stdin.text());
  audit.session_id = strAt(payload, "session_id");
  audit.transcript_path = strAt(payload, "transcript_path");
  const active = at(payload, "stop_hook_active");
  if (typeof active === "boolean") audit.stop_hook_active = active;
  if (active === true)
    return recordDecision(audit, "allow", "stop_hook_active");
  if (payload === undefined) {
    stderrLine("check failed open: malformed hook payload");
    return recordDecision(audit, "allow", "malformed_payload");
  }

  // agx workers end with a JSON report (summary/changes/checks) that agx parses as the run
  // result. A rewrite of that report makes agx fail the run as malformed, so an agx-dispatched
  // session (non-empty AGX_RUN_ID) is exempt from every reply rule.
  const agxRunId = process.env["AGX_RUN_ID"];
  if (agxRunId !== undefined && agxRunId !== "")
    return recordDecision(audit, "allow", "agx_worker_run");

  // The language rule applies only when settings.json names the declared policy language; a
  // missing or unreadable setting or policy turns that rule off, never the other rules.
  const language = await requiredLanguage(audit);

  // Keep the Stop response when it contains visible prose, but remove tool_use input strings
  // echoed into it. The transcript supplies typed text blocks when the response is only tool data
  // or older clients do not provide last_assistant_message.
  const response = strAt(payload, "last_assistant_message");
  const transcript = audit.transcript_path;
  if (response === undefined && (transcript === undefined || transcript === ""))
    return recordDecision(audit, "allow", "missing_response");

  audit.text_source =
    response === undefined ? "transcript" : "last_assistant_message";
  let selection: TranscriptSelection | undefined;
  if (transcript !== undefined && transcript !== "" && response !== "") {
    const result = await Result.tryPromise({
      try: () => finalAssistantText(transcript),
      catch: fileFailure(transcript),
    });
    // With a response in hand the check goes on over all of it, and says the transcript was not used.
    if (
      result.isErr() &&
      response !== undefined &&
      result.error._tag === "FileUnusable"
    )
      stderrLine(`transcript not read: ${result.error.message}`);
    if (result.isErr() && response === undefined) {
      const error = result.error.message;
      stderrLine(`check failed open: ${error}`);
      return recordDecision(audit, "allow", "check_error", error);
    }
    if (
      result.isOk() &&
      result.value instanceof Error &&
      response === undefined
    ) {
      stderrLine(`check failed open: ${result.value.message}`);
      return recordDecision(
        audit,
        "allow",
        "transcript_error",
        result.value.message,
      );
    }
    if (result.isOk() && !(result.value instanceof Error)) {
      selection = result.value;
    }
  }
  const responseText =
    response === undefined
      ? undefined
      : withoutToolInputs(response, selection?.toolInputs ?? []);
  const hasResponseText = responseText !== undefined && responseText !== "";
  let text: string;
  if (response === "") {
    text = response;
  } else if (hasResponseText) {
    text = responseText;
  } else if (selection !== undefined) {
    text = selection.text;
    audit.text_source = "transcript";
  } else {
    text = responseText ?? "";
  }
  audit.message_chars = text.length;
  const verdict = checkReply({ text, language });
  audit.rules = verdict.audit;
  if (verdict.reason === undefined)
    return recordDecision(
      audit,
      "allow",
      verdict.audit["classifier_reason"] ?? audit.language_rule_off ?? "pass",
    );

  process.stdout.write(
    `${hookJson({ decision: "block", reason: verdict.reason })}\n`,
  );
  return recordDecision(audit, "block", verdict.broken.join(","));
}

class ReplyUnchecked extends TaggedError("ReplyUnchecked")<{
  message: string;
}> {}

if (import.meta.main) {
  const home = process.env["HOME"] ?? homedir();
  const audit: DecisionAudit = {
    home,
    settings_path: join(home, ".claude", "settings.json"),
  };
  const result = await Result.tryPromise({
    try: () => main(audit),
    catch: (cause) => new ReplyUnchecked({ message: errorMessage(cause) }),
  });
  if (result.isErr()) {
    stderrLine(`check failed open: ${result.error.message}`);
    await recordDecision(audit, "allow", "check_error", result.error.message);
    process.exitCode = 0;
  } else {
    process.exitCode = result.value;
  }
}
