// Test helpers — each hook is exercised END-TO-END: spawned as a real process with a
// synthetic payload on stdin, asserting on exit code / stdout JSON / stderr. That tests
// the actual hook contract, not just the library functions.

import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@dotfiles/hooks/zod.ts";
import { parseJson } from "@dotfiles/hooks/narrow.ts";
import { decoded } from "@dotfiles/hooks/tests/decode.ts";
import { AGX_WORKER_ENV } from "@dotfiles/shared/src/worker-env.ts";

const HOOKS_DIR = join(REPO_ROOT, "agents/claude/hooks");

export function runHook(
  name: string,
  payload: unknown,
  env: Record<string, string> = {},
  cwd?: string,
  options: { inheritEnvironment?: boolean } = {},
): { code: number | null; stdout: string; stderr: string } {
  // AGX_RUN_ID is stripped from the inherited environment so that a test run inside an agx
  // worker does not leak its run identity into hooks; a test opts in through `env`.
  const inherited: NodeJS.ProcessEnv = {
    ...(options.inheritEnvironment === false ? {} : process.env),
  };
  delete inherited["AGX_RUN_ID"];
  const childEnv: NodeJS.ProcessEnv = {
    ...inherited,
    CLAUDE_HOOK_QUIET: "1",
    ...env,
  };
  delete childEnv[AGX_WORKER_ENV];
  const r = spawnSync(process.execPath, [join(HOOKS_DIR, name)], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env: childEnv,
    ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// The hookSpecificOutput a hook prints; only the fields the tests read are named, any other key
// is kept untouched. Every named field is optional because most decisions carry only some of them.
const DecisionSchema = z.looseObject({
  permissionDecision: z.string().optional(),
  permissionDecisionReason: z.string().optional(),
  additionalContext: z.string().optional(),
  hookEventName: z.string().optional(),
  sessionTitle: z.string().optional(),
});
export type Decision = z.infer<typeof DecisionSchema>;
const DecisionEnvelope = z.looseObject({ hookSpecificOutput: DecisionSchema });

class NoDecision extends TaggedError("NoDecision")<{ message: string }> {}

// PreToolUse hooks print one decision JSON on stdout (or nothing = silent pass). A caller of
// decisionOf expects a decision: it used to get null on empty stdout and then die on the first
// property read; it now dies here, naming the cause.
export async function decisionOf(
  stdout: string,
): Promise<Result<Decision, NoDecision>> {
  if (stdout.trim() === "") {
    return Result.err(
      new NoDecision({
        message:
          "decisionOf: the hook printed nothing (silent pass), so there is no decision",
      }),
    );
  }
  return Result.tryPromise({
    try: () =>
      Promise.try(
        () => decoded(DecisionEnvelope, parseJson(stdout)).hookSpecificOutput,
      ),
    catch: (cause) => new NoDecision({ message: errorMessage(cause) }),
  });
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeTranscript(entries: unknown[]): string {
  const p = join(tempDir("hooktest-"), "transcript.jsonl");
  writeFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
}

export const user = (text: string) => ({
  type: "user",
  message: { content: [{ type: "text", text }] },
});
export const assistant = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});
// A tool_result carrier — type "user" but no text blocks (bounds the turn like a real one).
export const toolResultUser = () => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: "x" }] },
});

// A HOME with an existing .claude/ dir (for hooks that write logs under ~/.claude).
export function tempHome(): string {
  const home = tempDir("hookhome-");
  mkdirSync(join(home, ".claude"));
  return home;
}
