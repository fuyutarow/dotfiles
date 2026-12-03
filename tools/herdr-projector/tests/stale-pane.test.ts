import { expect, test } from "bun:test";
import { oneShotCli, staleProjectionClears } from "#src/herdr-projector.ts";

test("a pane that is no longer an agent has its projected tokens cleared; agents and bare shells are left alone", () => {
  const panes = [
    { pane_id: "w1:p6", tokens: { fullname: "dotfiles-agt_0pqa" } },
    {
      pane_id: "w1:p7",
      tokens: {
        fullname: "agy · n/a(no session id)",
        alert_err: "✗ model and effort unobserved",
      },
    },
    { pane_id: "w5:pC" },
    { pane_id: "w5:pD", tokens: null },
  ];
  expect(staleProjectionClears(panes, new Set(["w1:p6"]))).toEqual([
    [
      "pane",
      "report-metadata",
      "w1:p7",
      "--source",
      "dotfiles:herdr-projector",
      "--clear-token",
      "fullname",
      "--clear-token",
      "alert_err",
    ],
  ]);
});

test("a one-shot claude/codex CLI run is not an agent; an interactive session, even with a prompt word, is", () => {
  expect(oneShotCli("claude", ["claude", "update"])).toBe(true);
  expect(
    oneShotCli("claude", ["claude", "plugin", "marketplace", "update"]),
  ).toBe(true);
  expect(oneShotCli("claude", ["claude", "-p", "hi"])).toBe(true);
  expect(oneShotCli("codex", ["codex", "exec", "x"])).toBe(true);
  expect(oneShotCli("claude", ["claude"])).toBe(false);
  expect(oneShotCli("claude", ["claude", "--resume", "abc"])).toBe(false);
  expect(oneShotCli("claude", ["claude", "fix the bug"])).toBe(false);
  expect(oneShotCli("codex", ["codex"])).toBe(false);
  expect(oneShotCli("agy", ["agy", "update"])).toBe(false);
});
