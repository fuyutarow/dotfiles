import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { hookJson, hookStderr } from "#hooks/lib.ts";
// Codex PreToolUse gate for spawn_agent (hook tool name "Agent"): every subagent names its model
// AND reasoning_effort explicitly, as one of the owner's allowed pairs (ALLOWED below). Nothing is
// injected. Fail closed: malformed input exits 2.
// The allowlist is mechanical only; role rationale belongs in base-coord.

import { at, obj, parseJson, str, strAt } from "@dotfiles/hooks/narrow.ts";

// Codex spawn_agent (hooks see it as tool "Agent") takes per-call `model` and
// `reasoning_effort` overrides — both keys observed in this machine's own session records
// (2026-09-27: 132 of 628 spawn_agent calls carried reasoning_effort). Nothing is implicit: both
// must be present and form an allowed pair, so Codex's default_subagent_model /
// default_subagent_reasoning_effort never decide silently.
//
// WHICH MODEL FAMILY may run at which effort is this table (owner's allowlist, 2026-09-27); a family
// absent from it is not dispatchable at all. The generation in the model's name is not judged.
const EFFORTS: Record<string, readonly string[] | "any"> = {
  terra: ["high"],
  sol: ["medium", "high"],
  luna: "any",
};

const CODEX_MODEL = /^gpt-\d+(?:\.\d+)*-([a-z][a-z0-9]*)$/u;

function effortsFor(family: string): string {
  const efforts = EFFORTS[family];
  if (efforts === "any") return "any value";
  return (efforts ?? []).map((e) => `'${e}'`).join(" or ");
}

const slugOf = (family: string): string => `gpt-<generation>-${family}`;

function allowedHelp(): string {
  return Object.keys(EFFORTS)
    .map((family) =>
      EFFORTS[family] === "any"
        ? `model:'${slugOf(family)}' with any reasoning_effort`
        : `model:'${slugOf(family)}' with reasoning_effort:${effortsFor(family)}`,
    )
    .join(", ");
}

// One finding for the (model, reasoning_effort) choice: the observed values plus the smallest
// exact edit, or null when the pair is allowed.
function pairProblem(
  model: string | null,
  effort: string | null,
): string | null {
  const help = allowedHelp();
  if (model === null && effort === null) {
    return `no model and no reasoning_effort — add one of: ${help}`;
  }
  if (model === null) {
    const fits = Object.keys(EFFORTS).filter((family) => {
      const efforts = EFFORTS[family];
      return efforts === "any" || (efforts ?? []).includes(effort ?? "");
    });
    return `model is missing (reasoning_effort '${effort}') — add model: ${fits.map((f) => `'${slugOf(f)}'`).join(" or ")}`;
  }
  const family = CODEX_MODEL.exec(model)?.[1] ?? "";
  const efforts = Object.hasOwn(EFFORTS, family) ? EFFORTS[family] : undefined;
  if (efforts === undefined) {
    return `model '${model}' is not allowed — ${help}`;
  }
  if (effort === null) {
    return `reasoning_effort is missing for model '${model}' — add reasoning_effort: ${effortsFor(family)}`;
  }
  if (efforts !== "any" && !efforts.includes(effort)) {
    return `model '${model}' with reasoning_effort '${effort}' is not allowed — set reasoning_effort: ${effortsFor(family)}`;
  }
  return null;
}

function denyMalformed(reason: string): number {
  hookStderr(`dispatch-contract: ${reason}\n`);
  return 2;
}

function output(decision: "allow" | "deny", reason: string): void {
  process.stdout.write(
    `${hookJson({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    })}\n`,
  );
}

class PayloadUnread extends TaggedError("PayloadUnread")<{
  message: string;
}> {}

async function main(): Promise<number> {
  const parsed = await Result.tryPromise({
    try: async () => parseJson(await Bun.stdin.text()),
    catch: (cause) => new PayloadUnread({ message: errorMessage(cause) }),
  });
  if (parsed.isErr()) return denyMalformed("invalid JSON payload");
  if (parsed.value === undefined) return denyMalformed("invalid JSON payload");
  const payload: unknown = parsed.value;
  const input = obj(at(payload, "tool_input"));
  if (
    obj(payload) === undefined ||
    strAt(payload, "tool_name") !== "Agent" ||
    input === undefined
  ) {
    return denyMalformed("unverifiable Agent payload");
  }

  const dispatchText = str(at(input, "message")) ?? str(at(input, "prompt"));
  if (dispatchText === undefined)
    return denyMalformed("Agent message/prompt must be a string");
  const rawModel = at(input, "model");
  if (rawModel !== undefined && typeof rawModel !== "string")
    return denyMalformed("model must be a string");
  const rawEffort = at(input, "reasoning_effort");
  if (rawEffort !== undefined && typeof rawEffort !== "string")
    return denyMalformed("reasoning_effort must be a string");
  const model = str(rawModel) ?? null;
  const effort = str(rawEffort) ?? null;

  const pair = pairProblem(model, effort);
  if (pair === null) return 0;
  output("deny", `dispatch-contract: ${pair}.`);
  return 0;
}

process.exitCode = await main();
