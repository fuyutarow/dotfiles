// Turn bodies for /quote, read from the transcript (agents/claude/hooks/quote-command.ts).
//
// A TURN is everything from one genuine user prompt to the next genuine user prompt. Inside it
// the assistant may emit several text blocks around tool calls, and the harness may start more
// model rounds without a new prompt: Stop-hook feedback (a meta user row) and background-task
// completion notices. None of those is a new turn, and none of those rounds is a quote unit by
// itself — the Stop hook fires once per round, so a per-Stop history keeps only each round's
// LAST block (typically a one-line status) and drops the report written before it.
//
// Read backward with the bounded tail reader, so cost follows the requested turns, not the
// whole session. Tool calls and tool results contribute no text.

import { arr, strAt } from "@dotfiles/hooks/narrow.ts";
import {
  readTranscriptTail,
  textBlocks,
  type TranscriptEntry,
} from "#hooks/lib/transcript-tail.ts";

export const BLOCK_SEPARATOR = "\n\n";

// Rows that carry a user-type entry without a person typing: injected by the harness.
const HARNESS_TEXT_PREFIXES = [
  "Stop hook feedback",
  "<task-notification",
  "<system-reminder",
  "[Request interrupted",
] as const;

function isToolResultCarrier(entry: TranscriptEntry): boolean {
  return (arr(entry.message?.content) ?? []).some(
    (block) => strAt(block, "type") === "tool_result",
  );
}

// A genuine prompt: a user entry on the main thread that a person sent. Newer transcripts say so
// with origin.kind "human" (absent on older ones, hence "absent or human"); the text prefixes
// cover transcripts that predate the origin field.
export function isGenuinePrompt(entry: TranscriptEntry): boolean {
  if (entry.type !== "user") return false;
  if (entry.isSidechain === true || entry.isMeta === true) return false;
  if (entry.originKind !== undefined && entry.originKind !== "human")
    return false;
  if (isToolResultCarrier(entry)) return false;
  const text = textBlocks(entry.message?.content).join("\n").trimStart();
  return !HARNESS_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function spokenBlocks(entry: TranscriptEntry): string[] {
  return textBlocks(entry.message?.content).filter(
    (text) => text.trim() !== "",
  );
}

// The last `count` turns that said something, oldest first; each is all of its assistant text
// blocks in order, joined by a blank line. A turn without any assistant text (a command that
// was blocked before reaching the model, an interrupted prompt) is not a quotable turn.
export async function turnBodiesTail(
  path: string,
  count: number,
): Promise<string[]> {
  const newestFirst: string[] = [];
  // Assistant text of the turn being read, newest message first.
  let pending: string[][] = [];
  const settle = (): void => {
    const blocks = pending.toReversed().flat();
    pending = [];
    if (blocks.length > 0) newestFirst.push(blocks.join(BLOCK_SEPARATOR));
  };
  for await (const entry of readTranscriptTail(path)) {
    if (entry.type === "assistant" && entry.isSidechain !== true) {
      pending.push(spokenBlocks(entry));
      continue;
    }
    if (!isGenuinePrompt(entry)) continue;
    settle();
    if (newestFirst.length >= count) break;
  }
  settle(); // the oldest turn when the transcript starts without its prompt
  return newestFirst.slice(0, count).toReversed();
}
