import { expect, test } from "bun:test";
import {
  notAnAgent,
  oneShotCli,
  staleProjectionClears,
} from "#src/herdr-projector.ts";

test("a pane that is no longer an agent has its projected tokens cleared; agents and bare shells are left alone", () => {
  const panes = [
    { pane_id: "w1:p6", tokens: { fullname: "dotfiles-agt_0pqa" } },
    {
      pane_id: "w1:p7",
      tokens: {
        fullname: "agy · n/a(no session id)",
        alert_err: "✘ model and effort unobserved",
      },
    },
    { pane_id: "w5:pC" },
    { pane_id: "w5:pD", tokens: null },
  ];
  expect(staleProjectionClears(panes, new Set(["w1:p6"]))).toStrictEqual([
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

test("a sessionless agent with no process of its vendor in the pane is not an agent (herdr's idle fallback)", () => {
  // The 2026-12-05 pane: m up's topgrade had run agy and claude, herdr still said agent "agy".
  const mUp = [
    { name: "mise", argv: ["mise", "run", "up"] },
    { name: "topgrade", argv: ["topgrade", "--disable", "containers"] },
    { name: "ruby", argv: ["ruby", "brew.rb", "upgrade"] },
  ];
  expect(notAnAgent("agy", mUp)).toBe(true);
  expect(notAnAgent("claude", mUp)).toBe(true);
  expect(
    notAnAgent("claude", [
      ...mUp,
      { name: "claude", argv: ["claude", "update"] },
    ]),
  ).toBe(true);
  // A live session process, even before herdr binds its session id, stays an agent.
  expect(notAnAgent("claude", [{ name: "claude", argv: ["claude"] }])).toBe(
    false,
  );
  expect(notAnAgent("btm", [{ name: "bun" }, { name: "btm" }])).toBe(false);
  // Unknown processes keep the pane an agent.
  expect(notAnAgent("claude", undefined)).toBe(false);
});
