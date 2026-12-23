import { expect, test } from "bun:test";
import { runsWithDispatcher, vendorOf } from "#src/agents.ts";

test("a session the Claude Code daemon starts runs the versioned binary and is still claude", () => {
  expect(
    vendorOf([
      "/home/u/.local/share/claude/versions/2.1.353",
      "--session-id",
      "e8b6cf3b-2d69-490a-ad5e-a9699415c1d7",
    ]),
  ).toBe("claude");
  expect(vendorOf(["/usr/lib/versions/2.1.353"])).toBeUndefined();
});

test("each running run keeps its dispatcher session, so a reader can count by session id", () => {
  expect(
    runsWithDispatcher([
      {
        id: "r1",
        started_at: "2026-12-20T00:00:00.000Z",
        dispatcher_session: "s1",
      },
      {
        id: "r2",
        started_at: "2026-12-20T00:01:00.000Z",
        dispatcher_session: null,
      },
      { id: "r3", started_at: null, dispatcher_session: "s1" },
    ]),
  ).toStrictEqual([
    {
      id: "r1",
      started_at: "2026-12-20T00:00:00.000Z",
      dispatcher_session: "s1",
    },
    {
      id: "r2",
      started_at: "2026-12-20T00:01:00.000Z",
      dispatcher_session: null,
    },
  ]);
});
