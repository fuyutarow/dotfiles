import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { hookJson, hookStderr } from "#hooks/lib.ts";
// Codex PreToolUse gate for spawn_agent (hook tool name "Agent"): every subagent names its model
// AND reasoning_effort explicitly, as one of the owner's allowed pairs (ALLOWED below). Nothing is
// injected. Fail closed: malformed input exits 2.
// The allowlist is mechanical only; role rationale belongs in base-coord. The generation
// floor is shared with enforce-model-floor.ts (agents/hooks/model-floor.toml).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  compareVersions,
  exampleSlug,
  floorOf,
  modelName,
  parseFloorConfig,
  type Floors,
} from "@dotfiles/shared/src/model-orders.ts";
import { at, obj, parseJson, str, strAt } from "@dotfiles/hooks/narrow.ts";

// Codex spawn_agent (hooks see it as tool "Agent") takes per-call `model` and
// `reasoning_effort` overrides — both keys observed in this machine's own session records
// (2026-09-27: 132 of 628 spawn_agent calls carried reasoning_effort). Nothing is implicit: both
// must be present and form an allowed pair, so Codex's default_subagent_model /
// default_subagent_reasoning_effort never decide silently.
//
// Two owners, two files. WHICH GENERATION may be ordered is the shared floor in
// agents/hooks/model-floor.toml (sol >= 6.1, ...; a newer generation passes with no edit here).
// WHICH EFFORT each family may run at is this table (owner's allowlist, 2026-09-27); a family
// absent from it is not dispatchable at all, whatever its floor says.
const EFFORTS: Record<string, readonly string[] | "any"> = {
  terra: ["high"],
  sol: ["medium", "high"],
  luna: "any",
};

const CONFIG_PATH =
  process.env["MODEL_FLOOR_CONFIG"] ??
  join(REPO_ROOT, "agents/hooks/model-floor.toml");

function effortsFor(family: string): string {
  const efforts = EFFORTS[family];
  if (efforts === "any") return "any value";
  return (efforts ?? []).map((e) => `'${e}'`).join(" or ");
}

/** The dispatchable slug of a family at its floor, e.g. `gpt-6.1-sol`, or the family name if it has no floor row. */
function slugAtFloor(floors: Floors, family: string): string {
  const row = floors.get(`openai:${family}`);
  return row === undefined ? family : exampleSlug(row);
}

function allowedHelp(floors: Floors): string {
  return Object.keys(EFFORTS)
    .map((family) => {
      const slug = slugAtFloor(floors, family);
      const efforts = EFFORTS[family];
      return efforts === "any"
        ? `model:'${slug}' (or newer) with any reasoning_effort`
        : `model:'${slug}' (or newer) with reasoning_effort:${effortsFor(family)}`;
    })
    .join(", ");
}

// One finding for the (model, reasoning_effort) choice: the observed values plus the smallest
// exact edit, or null when the pair is allowed.
function pairProblem(
  model: string | null,
  effort: string | null,
  floors: Floors,
): string | null {
  const help = allowedHelp(floors);
  if (model === null && effort === null) {
    return `no model and no reasoning_effort — add one of: ${help}`;
  }
  if (model === null) {
    const fits = Object.keys(EFFORTS).filter((family) => {
      const efforts = EFFORTS[family];
      return efforts === "any" || (efforts ?? []).includes(effort ?? "");
    });
    return `model is missing (reasoning_effort '${effort}') — add model: ${fits.map((f) => `'${slugAtFloor(floors, f)}'`).join(" or ")}`;
  }
  const name = modelName(model, "codex");
  const efforts = name === undefined ? undefined : EFFORTS[name.family];
  if (name === undefined || efforts === undefined) {
    return `model '${model}' is not allowed — ${help}`;
  }
  const row = floorOf(floors, name);
  if (row === undefined) {
    return `model '${model}' is not allowed — family '${name.family}' has no floor in agents/hooks/model-floor.toml; ${help}`;
  }
  if (compareVersions(name.version, row.min) < 0) {
    return `model '${model}' is generation ${name.version}, below the ${name.family} floor >= ${row.min} — use '${exampleSlug(row)}' or any newer ${name.family}`;
  }
  if (effort === null) {
    return `reasoning_effort is missing for model '${model}' — add reasoning_effort: ${effortsFor(name.family)}`;
  }
  if (efforts !== "any" && !efforts.includes(effort)) {
    return `model '${model}' with reasoning_effort '${effort}' is not allowed — set reasoning_effort: ${effortsFor(name.family)}`;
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

class FloorsUnreadable extends TaggedError("FloorsUnreadable")<{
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

  const floors = await Result.tryPromise({
    try: async () =>
      parseFloorConfig(Bun.TOML.parse(await readFile(CONFIG_PATH, "utf8"))),
    catch: (cause) => new FloorsUnreadable({ message: errorMessage(cause) }),
  });
  if (floors.isErr()) return denyMalformed(`cannot read ${CONFIG_PATH}`);
  if (!floors.value.ok)
    return denyMalformed(
      `${CONFIG_PATH} is invalid — ${floors.value.errors.join("; ")}`,
    );
  const pair = pairProblem(model, effort, floors.value.floors);
  if (pair === null) return 0;
  output("deny", `dispatch-contract: ${pair}.`);
  return 0;
}

process.exitCode = await main();
