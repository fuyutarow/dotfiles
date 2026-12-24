import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@dotfiles/hooks/narrow.ts";
import { decoded } from "@dotfiles/hooks/tests/decode.ts";
import { z } from "@dotfiles/hooks/zod.ts";
import { runHook, tempHome } from "#hooks/tests/helpers.ts";

describe("capture-last-response", () => {
  test("a Stop-hook retry replaces the blocked draft for the same turn", () => {
    const home = tempHome();
    const session = "capture-retry-session";
    const historyDir = join(home, ".cache", "claude", "last-response");
    mkdirSync(historyDir, { recursive: true });
    const history = join(historyDir, `${session}.jsonl`);

    expect(
      runHook(
        "capture-last-response.ts",
        {
          session_id: session,
          last_assistant_message: "以前のターン",
          stop_hook_active: false,
        },
        { HOME: home },
      ).code,
    ).toBe(0);
    expect(
      runHook(
        "capture-last-response.ts",
        {
          session_id: session,
          last_assistant_message: "English draft blocked by Stop",
          stop_hook_active: false,
        },
        { HOME: home },
      ).code,
    ).toBe(0);
    expect(
      runHook(
        "capture-last-response.ts",
        {
          session_id: session,
          last_assistant_message: "Stop hook が表示した日本語の最終返信です。",
          stop_hook_active: true,
        },
        { HOME: home },
      ).code,
    ).toBe(0);

    const records = readFileSync(history, "utf8")
      .trim()
      .split("\n")
      .map((line) => parseJson(line));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ text: "以前のターン" });
    expect(records[1]).toMatchObject({
      text: "Stop hook が表示した日本語の最終返信です。",
    });
    expect(readFileSync(history, "utf8")).not.toContain("English draft");

    const quote = runHook(
      "quote-command.ts",
      { session_id: session, cwd: home, command_args: "1" },
      { HOME: home, HERDR_ENV: "", SSH_CONNECTION: "remote", SSH_TTY: "" },
    );
    const output = decoded(
      z.object({ decision: z.string(), reason: z.string() }),
      parseJson(quote.stdout),
    );
    // The reply names the size of what it copied: the final answer, not the blocked draft.
    const size = Buffer.byteLength(
      "Stop hook が表示した日本語の最終返信です。",
    );
    expect(output.reason).toContain(`| ${size}B |`);
  });

  test("a new turn appends even after a prior retry", () => {
    const home = tempHome();
    const session = "capture-next-session";
    const historyDir = join(home, ".cache", "claude", "last-response");
    mkdirSync(historyDir, { recursive: true });
    const history = join(historyDir, `${session}.jsonl`);
    runHook(
      "capture-last-response.ts",
      {
        session_id: session,
        last_assistant_message: "final turn",
        stop_hook_active: true,
      },
      { HOME: home },
    );
    runHook(
      "capture-last-response.ts",
      {
        session_id: session,
        last_assistant_message: "next turn",
        stop_hook_active: false,
      },
      { HOME: home },
    );
    const texts = readFileSync(history, "utf8")
      .trim()
      .split("\n")
      .map((line) => decoded(z.object({ text: z.string() }), parseJson(line)))
      .map((record) => record.text);
    expect(texts).toStrictEqual(["final turn", "next turn"]);
  });
});

test("a history that cannot be read is not replaced by the newest reply", () => {
  const home = tempHome();
  const historyDir = join(home, ".cache", "claude", "last-response");
  mkdirSync(historyDir, { recursive: true });
  const history = join(historyDir, "locked.jsonl");
  writeFileSync(history, '{"text":"kept"}\n');
  chmodSync(history, 0o200); // writable, not readable
  runHook(
    "capture-last-response.ts",
    { session_id: "locked", last_assistant_message: "newest" },
    { HOME: home },
  );
  chmodSync(history, 0o600);
  expect(readFileSync(history, "utf8")).toBe('{"text":"kept"}\n');
});
