import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "@dotfiles/hooks/zod.ts";
import { parseJson } from "@dotfiles/hooks/narrow.ts";
import { runHook, tempHome } from "#hooks/tests/helpers.ts";
import { decoded } from "@dotfiles/hooks/tests/decode.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

const Output = z.object({ decision: z.string(), reason: z.string() });

async function runQuote(
  count: number,
  turnCount: number,
  env: Record<string, string> = {},
  prepareHome?: (home: string) => void | Promise<void>,
) {
  const home = tempHome();
  await prepareHome?.(home);
  // The hook's only clipboard route is the `smart-copy` command on PATH. The default stand-in fails
  // the way the real command does when no route works. `stubDir` is put first on PATH.
  const stubDir = join(home, "stub-bin");
  mkdirSync(stubDir, { recursive: true });
  const stub = join(stubDir, "smart-copy");
  if (!existsSync(stub)) {
    await writeStub(
      stub,
      `cat > /dev/null\necho "smart-copy: terminal: no terminal reachable (tried /dev/tty)" >&2\nexit 1\n`,
    );
  }
  const session = "quote-test-session";
  const historyDir = join(home, ".cache", "claude", "last-response");
  mkdirSync(historyDir, { recursive: true });
  const turns = Array.from(
    { length: turnCount },
    (_, i) => `response ${i + 1}`,
  );
  writeFileSync(
    join(historyDir, `${session}.jsonl`),
    `${turns.map((text) => JSON.stringify({ text })).join("\n")}\n`,
  );
  const result = runHook(
    "quote-command.ts",
    { session_id: session, cwd: home, command_args: String(count) },
    {
      HOME: home,
      PATH: `${stubDir}:${process.env["PATH"] ?? ""}`,
      SSH_CONNECTION: "100.81.222.57 50000 100.110.117.86 2222",
      ...env,
    },
  );
  return {
    home,
    turns,
    result,
    output: decoded(Output, parseJson(result.stdout)),
  };
}

async function writeStub(path: string, body: string): Promise<void> {
  await standIn(path, `#!/bin/sh\n${body}`);
}

// A stand-in `smart-copy` that records what it was given and with which arguments.
async function capturingClipboard(home: string): Promise<void> {
  mkdirSync(join(home, "stub-bin"), { recursive: true });
  await writeStub(
    join(home, "stub-bin", "smart-copy"),
    `cat > "${home}/clipboard.txt"\nprintf "%s" "$#" > "${home}/clipboard.argc"\n`,
  );
}

describe("quote-command: output mode follows the requested count", () => {
  test("50 requests the clipboard path", async () => {
    const { home, result, output } = await runQuote(50, 51);
    expect(result.code).toBe(0);
    expect(output.decision).toBe("block");
    expect(output.reason).toContain("Could not copy this quote");
    expect(output.reason).toContain("no terminal reachable");
    expect(output.reason).toContain("response 2");
    expect(output.reason).not.toContain("response 1\n");
    expect(readdirSync(join(home, ".cache", "claude"))).not.toContain(
      "quote-exports",
    );
  });

  test("51 saves the selected turns to a text file", async () => {
    const { result, output } = await runQuote(51, 51);
    expect(result.code).toBe(0);
    expect(output.decision).toBe("block");
    const file = output.reason.match(/ at (\/\S+?\.txt)(?=[. ])/u)?.[1];
    expect(file).toBeDefined();
    const text = readFileSync(file ?? "", "utf8");
    // Head: from <name> | MM-DD HH:MM | turns: N | <bytes>B | <user>@<host> — no cwd.
    expect(text.split("\n")[0]).toMatch(
      /^from quote-test-session \| \d{2}-\d{2} \d{2}:\d{2}[+-]\d{2}(?:\d{2})? \| turns: 51 \| \d+B \| [^\s@|]+@[^\s@|]+$/u,
    );
    expect(text).toContain("turns: 51");
    expect(text).toContain("response 1");
    expect(text).toContain("response 51");
    expect(output.reason).toContain("scp -P 2222");
    expect(output.reason).toContain(`${userInfo().username}@100.110.117.86:`);
    expect(output.reason).toContain("in a local terminal");
  });

  test("51 saves a file even when only one turn has been captured", async () => {
    const { result, output } = await runQuote(51, 1);
    expect(result.code).toBe(0);
    expect(output.reason).toContain("only 1 turn captured so far");
    expect(output.reason).toContain("/quote-exports/");
  });

  test("an explicit SSH alias works without inherited SSH connection metadata", async () => {
    const { output } = await runQuote(51, 1, {
      SSH_CONNECTION: "",
      QUOTE_DOWNLOAD_SSH_TARGET: "workbox",
    });
    expect(output.reason).toContain("scp 'workbox:");
  });

  test("the download command goes through smart-copy", async () => {
    const { home, output } = await runQuote(51, 1, {}, capturingClipboard);
    expect(output.reason).toContain("Download command copied");
    // The block message carries the same header the quote starts with.
    expect(output.reason).toMatch(
      /for from \S+ \| \d{2}-\d{2} \d{2}:\d{2}[+-]\d{2}(?:\d{2})? \| turns: \d+ \| \d+B \| [^\s@|]+@[^\s@|.]+/u,
    );
    const copied = readFileSync(join(home, "clipboard.txt"), "utf8");
    expect(copied).toMatch(/^scp -P 2222 /u);
    expect(copied).toContain("@100.110.117.86:");
    expect(copied).not.toContain("response 1");
  });

  test("missing SSH metadata never claims a local download happened", async () => {
    const { output } = await runQuote(51, 1, { SSH_CONNECTION: "" });
    expect(output.reason).toContain("No SSH download target is available");
    expect(output.reason).not.toContain("Download command copied");
  });

  test("a quote of 1-50 turns is piped to smart-copy with no arguments", async () => {
    const { home, output } = await runQuote(1, 1, {}, capturingClipboard);
    expect(output.reason).toContain(
      "Copied to clipboard — from quote-test-session",
    );
    const copied = readFileSync(join(home, "clipboard.txt"), "utf8");
    expect(copied).toMatch(/^from quote-test-session \| /u);
    expect(copied).toContain("response 1");
    expect(readFileSync(join(home, "clipboard.argc"), "utf8")).toBe("0");
  });

  test("a failed copy says why and prints the quote for hand-copying", async () => {
    const { output } = await runQuote(1, 1);
    expect(output.reason).toContain(
      "Could not copy this quote: smart-copy exited with 1: smart-copy: terminal: no terminal reachable",
    );
    expect(output.reason).toContain("Select this to copy it by hand");
    expect(output.reason).toContain("response 1");
  });

  test("a missing smart-copy says how to install it and still prints the quote", async () => {
    const empty = join(tempHome(), "empty-path");
    mkdirSync(empty, { recursive: true });
    // The hook resolves the agent name through `bun` on PATH; smart-copy alone is absent.
    symlinkSync(process.execPath, join(empty, "bun"));
    const { output } = await runQuote(1, 1, { PATH: empty });
    expect(output.reason).toContain(
      "smart-copy is not on PATH; run mise run deps in the dotfiles checkout",
    );
    expect(output.reason).toContain("response 1");
  });
});

// --- Transcript-backed turns -------------------------------------------------------------
// A turn runs from one genuine user prompt to the next. The fixture mirrors a real Claude Code
// transcript: one row per content block, human prompts carry origin.kind "human", Stop-hook
// feedback is a meta user row, and a finished background task arrives as a task-notification.

type Row = Record<string, unknown>;
const human = (text: string): Row => ({
  type: "user",
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
const assistantText = (text: string, extra: Row = {}): Row => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
  ...extra,
});
const toolUse = (): Row => ({
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
  },
});
const toolResult = (): Row => ({
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
  },
});
const stopHookFeedback = (): Row => ({
  type: "user",
  isMeta: true,
  rowSource: "hook",
  message: {
    role: "user",
    content: "Stop hook feedback:\n[command hook 8]: declare workers=N\n",
  },
});
const taskNotification = (): Row => ({
  type: "user",
  origin: { kind: "task-notification" },
  message: {
    role: "user",
    content: "<task-notification>\n<task-id>b1</task-id>\n</task-notification>",
  },
});

async function runQuoteTranscript(count: number, rows: readonly Row[]) {
  const home = tempHome();
  await capturingClipboard(home);
  const transcript = join(home, "transcript.jsonl");
  writeFileSync(
    transcript,
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  // A per-Stop history that holds ONLY the last block of each round, as capture-last-response
  // writes it — the transcript must win over it.
  const historyDir = join(home, ".cache", "claude", "last-response");
  mkdirSync(historyDir, { recursive: true });
  writeFileSync(
    join(historyDir, "quote-test-session.jsonl"),
    `${JSON.stringify({ text: "workers=0 です。" })}\n`,
  );
  const result = runHook(
    "quote-command.ts",
    {
      session_id: "quote-test-session",
      cwd: home,
      transcript_path: transcript,
      command_args: String(count),
    },
    {
      HOME: home,
      PATH: `${join(home, "stub-bin")}:${process.env["PATH"] ?? ""}`,
    },
  );
  return {
    output: decoded(Output, parseJson(result.stdout)),
    clipboard: readFileSync(join(home, "clipboard.txt"), "utf8"),
  };
}

const longReport =
  "骨子は B の上の有限の制御 T です。\n- C1 を反映\n- J2 を反映";

describe("quote-command: a turn is every assistant text block between two genuine prompts", () => {
  const rows: Row[] = [
    human("first question"),
    assistantText("first answer"),
    human("second question"),
    assistantText(longReport),
    toolUse(),
    toolResult(),
    assistantText("sent it to the reviewer"),
    stopHookFeedback(),
    assistantText("workers=1 です。次の確認は 09:00 JST です。"),
    taskNotification(),
    assistantText("the reviewer finished"),
    stopHookFeedback(),
    assistantText("workers=0 です。全員、手が空いています。"),
  ];

  test("the report written before the final declaration is kept, in order, blank-line joined", async () => {
    const { output, clipboard } = await runQuoteTranscript(1, rows);
    expect(output.reason).toContain("turns: 1");
    const body = clipboard.split("\n").slice(1).join("\n");
    expect(body).toBe(
      [
        longReport,
        "sent it to the reviewer",
        "workers=1 です。次の確認は 09:00 JST です。",
        "the reviewer finished",
        "workers=0 です。全員、手が空いています。",
      ].join("\n\n"),
    );
    // Not the per-Stop history, and no tool call or tool result text.
    expect(clipboard).not.toContain("first answer");
    expect(clipboard).not.toContain("tool_use");
    expect(clipboard).not.toContain("Stop hook feedback");
    expect(clipboard).not.toContain("task-notification");
  });

  test("Stop-hook feedback and task notifications do not split a turn; count 2 gives two turns", async () => {
    const { output, clipboard } = await runQuoteTranscript(2, rows);
    expect(output.reason).toContain("turns: 2");
    const body = clipboard.split("\n").slice(1).join("\n");
    const [first, second] = body.split("\n\n---\n\n");
    expect(first).toBe("first answer");
    expect(second).toContain(longReport);
    expect(second).toContain("the reviewer finished");
  });

  test("a /quote prompt without a reply and a sidechain reply are not turns or body text", async () => {
    const { clipboard } = await runQuoteTranscript(1, [
      human("question"),
      assistantText("answer"),
      assistantText("a subagent's text", { isSidechain: true }),
      human("/quote 3"),
    ]);
    expect(clipboard.split("\n").slice(1).join("\n")).toBe("answer");
  });

  test("without a transcript the per-Stop history is used and the reason says so", async () => {
    const { output } = await runQuote(1, 1, {}, capturingClipboard);
    expect(output.reason).toContain("the hook input names no transcript");
    expect(output.reason).toContain("only the last reply of one Stop round");
  });

  test("a count beyond the transcript says how many turns it has", async () => {
    const { output } = await runQuoteTranscript(5, rows);
    expect(output.reason).toContain("turns: 2");
    expect(output.reason).toContain("only 2 turns captured so far");
  });
});
