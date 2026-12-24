import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { hookJson, hookStderr } from "#hooks/lib.ts";
// Stop hook — groundless-claim guard.
//
// WARNS (never blocks) when the assistant's final text this turn makes a
// grounding-required claim ("達成", "実証", "世界初", …) with NO verification
// denominator attached (分母 / 照合 / file:line / git show|log|diff / URL / 監査 / …).
// This mechanizes acting-as-director P0/P6 — 規律は散文としては存在するが執行系が無い —
// by making "cite your denominator" a mechanical nudge instead of a norm nobody enforces.
//
// Safety (mirrors detect-audit-theater.ts):
//   0. FAIL OPEN     — any error -> exit 0 (never break a turn).
//   1. LOOP GUARD    — stop_hook_active -> exit 0 (avoids re-firing on the forced stop).
//   2. CONTEXT GATE  — the turn must be >= MIN_LINES lines; short conversational replies
//                      (a quick "ok", a one-line answer) are exempt by construction.
//   3. TURN-SCOPED   — only this turn's assistant text (lib.turnText).
//   4. CODE-STRIPPED — fences, inline spans, and > blockquotes removed first, so a
//                      QUOTED claim/denominator example never fires or satisfies.
//
// WARN-mode contract: this hook NEVER exits 2. On a hit it prints
// `{"systemMessage": "..."}` to stdout and exits 0 — a nudge the harness surfaces to the
// user, not a block that feeds back into the transcript.

import { at, strAt } from "@dotfiles/hooks/narrow.ts";
import { readStdinJson, stripCode, turnTextTail } from "#hooks/lib.ts";

const MIN_LINES = 8;

// CLAIM tokens — grounding-required assertions that demand a denominator. Regex list is
// fixed by spec; do not extend beyond what's named there.
const CLAIM_TOKENS: Array<{ name: string; re: RegExp }> = [
  { name: "達成", re: /達成/u },
  { name: "決着", re: /決着/u },
  { name: "確定", re: /確定/u },
  { name: "実証", re: /実証/u },
  { name: "合格", re: /合格/u },
  { name: "新規性", re: /新規性/u },
  { name: "前例がない", re: /前例が(?:ない|無い)/u },
  {
    name: "存在しない/見つからなかった",
    re: /(?:存在しない|見つからなかった)/u,
  },
  { name: "frontier", re: /\bfrontier\b/iu },
  { name: "初の", re: /初の/u },
  { name: "世界初", re: /世界初/u },
  { name: "全て…済み", re: /全て[\s\S]{0,30}済(?:み|んだ)/u },
];

// path:line citation regex — extended (per spec's explicit allowance) beyond the example
// extensions for robustness in this TS/JS-heavy repo; the TOKEN LISTS above/below are not
// extended, only this pattern's file-extension alternation.
const PATH_LINE_RE = /[\w./-]+\.(?:md|ts|tsx|js|jsx|py|jl|rs|go|rb|sh):\d+/u;

// DENOMINATOR tokens — any ONE of these in the same (code-stripped) message satisfies.
const DENOMINATOR_PATTERNS: RegExp[] = [
  /分母/u,
  /照合/u,
  /ccc\s+search/iu,
  /ccc\s+grep/iu,
  /\brecall\b/iu,
  /正本/u,
  /git\s+(?:show|log|diff)\b/iu,
  /https?:\/\/\S+/u,
  /検証手段/u,
  /監査/u,
  PATH_LINE_RE,
];

async function main(): Promise<number> {
  const payload = readStdinJson();
  if (at(payload, "stop_hook_active") === true) return 0;
  const transcript = strAt(payload, "transcript_path");
  if (transcript === undefined || transcript === "") return 0;

  const turn = await turnTextTail(transcript);
  if (turn === "") return 0;

  // CONTEXT GATE — short conversational replies are exempt.
  if ([...turn.matchAll(/\n/gu)].length + 1 < MIN_LINES) return 0;

  const stripped = stripCode(turn, { blockquotes: true });

  const claimHit = CLAIM_TOKENS.find((c) => c.re.test(stripped));
  if (claimHit === undefined) return 0;

  const hasDenominator = DENOMINATOR_PATTERNS.some((re) => re.test(stripped));
  if (hasDenominator) return 0;

  const systemMessage = [
    `Groundless claim: "${claimHit.name}" appears in this turn's answer with no verification denominator attached.`,
    "Cite the 分母: what was checked against what (照合/正本), a file:line, git show/log/diff, a URL, or name the 検証手段/監査 — or soften the claim.",
  ].join("\n");

  process.stdout.write(hookJson({ systemMessage }));
  return 0;
}

class ReplyUnchecked extends TaggedError("ReplyUnchecked")<{
  message: string;
}> {}

const r = await Result.tryPromise({
  try: main,
  catch: (cause) => new ReplyUnchecked({ message: errorMessage(cause) }),
});
// FAIL OPEN: an advisory check does not hold a reply it cannot read; it says so.
if (r.isErr()) hookStderr(r.error.message);
process.exitCode = r.isOk() ? r.value : 0;
