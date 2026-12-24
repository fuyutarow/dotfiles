import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "@dotfiles/hooks/zod.ts";
import { parseJson } from "@dotfiles/hooks/narrow.ts";
import { runHook, tempHome } from "#hooks/tests/helpers.ts";
import { promptParts } from "#hooks/prompt-stamp.ts";
import { decoded } from "@dotfiles/hooks/tests/decode.ts";
import { fleetSessionFixture } from "#hooks/tests/fleet-session-fixture.ts";

const HOOK = "log-sys-snapshot.ts";
const LINE = "Sys: CPU 25% · RAM 18% (10.0/54.9G) · VRAM 28% (3.3/12.0G)";

function homeWithCache(ageMs: number): string {
  const home = tempHome();
  mkdirSync(join(home, ".cache", "claude"), { recursive: true });
  writeFileSync(
    join(home, ".cache", "claude", "statusline-sys.json"),
    JSON.stringify({
      at: Temporal.Now.instant().epochMilliseconds - ageMs,
      line: LINE,
    }),
  );
  return home;
}

function writeSession(
  home: string,
  sid: string,
  rows: string[],
  ageMs = 1_000,
): void {
  const dir = join(home, ".cache", "claude", "statusline-session");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sid}.json`),
    JSON.stringify({
      at: Temporal.Now.instant().epochMilliseconds - ageMs,
      rows: rows.map((line) => ({ line })),
    }),
  );
}
// The hook prefixes user@host and the event time and joins fields with the bar's dimmed "|"; strip both.
const ESC = String.fromCodePoint(0x1b);
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");
const Message = z.looseObject({ systemMessage: z.string() });
const messageOf = (stdout: string): string =>
  decoded(Message, parseJson(stdout)).systemMessage;
const body = (stdout: string): string =>
  messageOf(stdout)
    .replace(ANSI, "")
    .replace(/^\[dotfiles:sys-snapshot\] /u, "")
    .replace(/^[^@\s]+@[^:\s]+:\d\d-\d\d \d\d:\d\d[+-]\d\d(?:\d\d)? \| /u, "") // the prompt-stamp.ts head, offset included
    .replace(/ \| Agx: n\/a \(agx not found on PATH\)$/u, "");
// Each fire starts a fresh cadence window unless `keep` says otherwise. agx is kept off PATH so
// the line ends in a fixed "Agx: n/a (...)" segment, which body() strips; agx-runs.test.ts owns it.
const fire = (home: string, event: string, keep = false) => {
  if (!keep)
    rmSync(join(home, ".cache", "claude", "sys-log"), {
      recursive: true,
      force: true,
    });
  return runHook(
    HOOK,
    { hook_event_name: event, session_id: "s1" },
    {
      HOME: home,
      PATH: "/nonexistent",
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_RUNTIME_DIR: join(home, "runtime"),
    },
  );
};

describe("log-sys-snapshot", () => {
  test("fresh statusline rows retain both provider limits and resets over the reduced fleet handoff", async () => {
    const home = homeWithCache(1_000);
    await fleetSessionFixture(home);
    writeSession(home, "s1", [
      "Ctx: 42% (168k/400k)",
      "Rate: claude 5h 23% ⟳12:34(55% 23%) · 7d 47% ⟳Jan 22 23:45(62% 47%) | codex 5h 31% ⟳14:10(70% 31%) · 7d 52% ⟳Jan 25 08:00(80% 52%) | Jev n/a (usage sample unavailable)",
    ]);
    const msg = body(fire(home, "Stop").stdout);
    expect(msg).toContain("Ctx: 42% (168k/400k)");
    expect(msg).toContain("claude 5h 23% ⟳12:34(55% 23%)");
    expect(msg).toContain("7d 47% ⟳Jan 22 23:45(62% 47%)");
    expect(msg).toContain("codex 5h 31% ⟳14:10(70% 31%)");
    expect(msg).toContain("7d 52% ⟳Jan 25 08:00(80% 52%)");
    expect(msg).toContain("Jev n/a (usage sample unavailable)");
    expect(msg).not.toContain("Rate: 5h 40% · 7d 60%");
  });

  test("unavailable published rows fall back to valid same-session fleet facts", async () => {
    const home = homeWithCache(1_000);
    await fleetSessionFixture(home);
    writeSession(home, "s1", ["Ctx: n/a", "Rate: n/a"]);
    expect(body(fire(home, "Stop").stdout)).toBe(
      `Ctx: 120k 60% | Rate: 5h 40% · 7d 60% | ${LINE}`,
    );

    const stale = homeWithCache(1_000);
    await fleetSessionFixture(stale);
    writeSession(
      stale,
      "s1",
      ["Ctx: 609k 61%", "Rate: claude 5h 23%"],
      10 * 60_000,
    );
    expect(body(fire(stale, "Stop").stdout)).toBe(
      `Ctx: 120k 60% | Rate: 5h 40% · 7d 60% | ${LINE}`,
    );
  });

  test("fresh provider unavailability keeps its label and reason instead of fleet numbers", async () => {
    const home = homeWithCache(1_000);
    await fleetSessionFixture(home);
    writeSession(home, "s1", [
      "Ctx: 610k 61%",
      "Rate: claude 5h 23% ⟳12:34 · 7d 47% ⟳Jan 22 23:45 | codex n/a (no fresh Codex rate event) | Jev n/a (usage sample unavailable)",
    ]);
    const msg = body(fire(home, "Stop").stdout);
    expect(msg).toContain("claude 5h 23% ⟳12:34");
    expect(msg).toContain("codex n/a (no fresh Codex rate event)");
    expect(msg).not.toContain("5h 40% · 7d 60%");
  });

  test("another fleet session never supplies this session's context or rates", async () => {
    const home = homeWithCache(1_000);
    await fleetSessionFixture(home, "other");
    expect(body(fire(home, "Stop").stdout)).toBe(LINE);
  });

  test("handoff unavailable reasons replace legacy rows and remain on one line", async () => {
    const home = homeWithCache(1_000);
    const { session, path } = await fleetSessionFixture(home);
    const na = { na: true, why: "not observed\nthis turn" };
    writeSession(home, "s1", ["Ctx: n/a", "Rate: n/a"]);
    await Bun.write(path, JSON.stringify({ ...session, ctx: na, rate: na }));
    expect(body(fire(home, "Stop").stdout)).toBe(
      `Ctx: n/a (not observed this turn) | Rate: n/a (not observed this turn) | ${LINE}`,
    );
    await Bun.write(
      path,
      JSON.stringify({ ...session, ctx: { tokens: 999, pct: 0.5 } }),
    );
    expect(body(fire(home, "Stop").stdout)).toContain("Ctx: 999 0.5%");
  });

  test("malformed or mismatched fleet files fall back without suppressing Sys", async () => {
    const home = homeWithCache(1_000);
    const { session, path } = await fleetSessionFixture(home);
    for (const text of [
      "{bad",
      "null",
      JSON.stringify({ ...session, session_id: "other" }),
    ]) {
      await Bun.write(path, text);
      expect(body(fire(home, "Stop").stdout)).toBe(LINE);
    }
  });

  test("handoff data survives old updated_at and null legacy cache", async () => {
    const home = homeWithCache(1_000);
    const { session, path } = await fleetSessionFixture(home);
    await Bun.write(
      path,
      JSON.stringify({ ...session, updated_at: "2020-01-01T00:00:00Z" }),
    );
    writeSession(home, "s1", []);
    await Bun.write(
      join(home, ".cache/claude/statusline-session/s1.json"),
      "null",
    );
    const msg = body(fire(home, "Stop").stdout);
    expect(msg).toContain("Ctx: 120k 60%");
    expect(msg).toContain("Rate: 5h 40% · 7d 60%");
  });
  test("Stop attaches the cached Sys row as a systemMessage", () => {
    const r = fire(homeWithCache(1_000), "Stop");
    expect(r.code).toBe(0);
    expect(body(r.stdout)).toBe(LINE);
  });

  test("one line: user@host:local event time, then the fields, joined by the bar's dimmed |", () => {
    const msg = messageOf(fire(homeWithCache(1_000), "Stop").stdout);
    expect(msg).not.toContain("\n");
    const { user, host } = promptParts("");
    expect(
      msg.replace(ANSI, "").replace(/^\[dotfiles:sys-snapshot\] /u, ""),
    ).toMatch(
      new RegExp(
        `^${RegExp.escape(`${user}@${host}:`)}\\d\\d-\\d\\d \\d\\d:\\d\\d[+-]\\d\\d(?:\\d\\d)? \\| Sys: CPU 25%`,
        "u",
      ),
    );
  });
  test("within a minute of the last line, Stop and PostToolUse both stay silent", () => {
    const home = homeWithCache(1_000);
    expect(fire(home, "Stop").stdout).toContain(LINE);
    for (const event of ["PostToolUse", "Stop"]) {
      const r = fire(home, event, true);
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("");
    }
  });

  // 2026-12-07: a line a minute during a long turn stacked five lines under one tool group.
  test("two minutes after the last line, a Stop prints but a PostToolUse stays silent", () => {
    const home = homeWithCache(1_000);
    const stateDir = join(home, ".cache", "claude", "sys-log");
    const lastLineAt = (msAgo: number) => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, "s1.last"),
        `${Temporal.Now.instant().epochMilliseconds - msAgo}\n`,
      );
    };
    lastLineAt(2 * 60_000);
    expect(fire(home, "PostToolUse", true).stdout.trim()).toBe("");
    expect(fire(home, "Stop", true).stdout).toContain(LINE);
    lastLineAt(11 * 60_000);
    expect(fire(home, "PostToolUse", true).stdout).toContain(LINE);
  });

  // 2026-12-05: four parallel Reads printed four identical lines; their hooks raced the state file.
  test("hooks fired together by parallel tool calls print one line", async () => {
    const home = homeWithCache(1_000);
    // A slow agx widens the window between reading and writing the last time, as the real
    // `agx status` (up to 2 s) does; with no agx the window is too short to show the race.
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "agx"), "#!/bin/sh\nsleep 0.3\nexit 1\n", {
      mode: 0o755,
    });
    const runs = Array.from({ length: 4 }, () =>
      Bun.spawn(
        [process.execPath, join(REPO_ROOT, "agents/claude/hooks", HOOK)],
        {
          stdin: new Blob([
            JSON.stringify({
              hook_event_name: "PostToolUse",
              session_id: "s1",
            }),
          ]),
          stdout: "pipe",
          env: {
            ...process.env,
            HOME: home,
            PATH: `${bin}:/usr/bin:/bin`,
            XDG_STATE_HOME: join(home, ".local", "state"),
            XDG_RUNTIME_DIR: join(home, "runtime"),
          },
        },
      ),
    );
    const outs = await Promise.all(
      runs.map(async (run) => (await new Response(run.stdout).text()).trim()),
    );
    expect(outs.filter((out) => out !== "")).toHaveLength(1);
  });

  test("a stale reading is not shown", () => {
    const r = fire(homeWithCache(10 * 60_000), "Stop");
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  test("no cache is fail-open: exit 0, no output", () => {
    const r = fire(tempHome(), "Stop");
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });
  test("legacy bare unavailable session rows cannot reach Stop", () => {
    const home = homeWithCache(1_000);
    writeSession(home, "s1", [
      "Ctx: 610k n/a",
      "Rate: claude n/a · 5h n/a · 7d n/a",
    ]);
    expect(body(fire(home, "Stop").stdout)).toBe(LINE);
  });
  test("a legacy bare unavailable Sys cache waits for the next sampler publication", async () => {
    const home = homeWithCache(1_000);
    await Bun.write(
      join(home, ".cache/claude/statusline-sys.json"),
      JSON.stringify({
        at: Temporal.Now.instant().epochMilliseconds,
        line: "Sys: CPU n/a",
      }),
    );
    expect(fire(home, "Stop").stdout).toBe("");
  });
  test("a cached colored row is preferred over the plain one", () => {
    const home = homeWithCache(1_000);
    const cache = join(home, ".cache", "claude", "statusline-sys.json");
    const colored =
      "\u001B[38;5;74mSys:\u001B[0m CPU \u001B[38;5;71m25%\u001B[0m";
    const cur = decoded(
      z.looseObject({}),
      parseJson(readFileSync(cache, "utf8")),
    );
    writeFileSync(cache, JSON.stringify({ ...cur, ansi: colored }));
    expect(messageOf(fire(home, "Stop").stdout)).toContain(colored);
  });
  const CTX = "Ctx: 120k 60%";
  const RATE = "Rate: 5h 40% ⟳2h · 7d 60% ⟳5d";
  test("this session's rows follow the time in the order given: Ctx, Rate, then Sys", () => {
    const home = homeWithCache(1_000);
    writeSession(home, "s1", [CTX, RATE]);
    expect(body(fire(home, "Stop").stdout)).toBe(`${CTX} | ${RATE} | ${LINE}`);
  });
  test("another session's rows are never shown here", () => {
    const home = homeWithCache(1_000);
    writeSession(home, "other", ["Ctx: 9k 5%", "Rate: 7d 51% ⟳5d"]);
    expect(body(fire(home, "Stop").stdout)).toBe(LINE);
  });
  test("stale or empty session rows leave only the Sys row", () => {
    const stale = homeWithCache(1_000);
    writeSession(stale, "s1", [CTX, RATE], 10 * 60_000);
    expect(body(fire(stale, "Stop").stdout)).toBe(LINE);
    const empty = homeWithCache(1_000);
    writeSession(empty, "s1", [""]);
    expect(body(fire(empty, "Stop").stdout)).toBe(LINE);
  });
});

test("the hook preserves the formatter-owned Sys row even if GPU owner state changes", async () => {
  const home = homeWithCache(1_000);
  const at = Temporal.Now.instant().epochMilliseconds;
  await Bun.write(
    join(home, ".local", "state", "gpu-owner.json"),
    JSON.stringify({
      schema: 1,
      attemptAt: at,
      unresponsiveSince: at,
      devices: [],
      processes: [],
      samples: [],
    }),
  );
  expect(body(fire(home, "Stop").stdout)).toBe(LINE);
});

test("a claim that cannot be read is not taken over", () => {
  const home = homeWithCache(1_000);
  const dir = join(home, ".cache", "claude", "sys-log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.claim"), "1\n", { mode: 0o200 });
  expect(fire(home, "Stop", true).stdout).toBe("");
});
