import { test, expect } from "bun:test";
import { Result } from "@dotfiles/shared/src/result.ts";
import { stale } from "#src/errors.ts";
import { render } from "#src/format.ts";
import type { Dataframe } from "#src/dataframe.ts";
import { readAgxJobRuns, Rows } from "#src/agx-job-runs.ts";
import { AgxStatusSchema, adaptAgxStatus } from "#src/agx-snapshot.ts";
import { jsonOf, z } from "#src/zod.ts";
import { buildDataframe } from "#src/build-dataframe.ts";
import { mkdtemp } from "node:fs/promises";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerSources } from "#src/owner-state.ts";
import { dur } from "#src/jobs.ts";

const base: Dataframe = {
  cwd: "/tmp",
  sid: "session",
  model: "test",
  wfOn: false,
  rc: "off",
  rlModel: [],
  cpuPct: Result.ok(1),
  ram: Result.err(stale("fixture", "unknown")),
  vram: undefined,
  disks: Result.ok([]),
};
const liveRow = (
  ticket: string,
  dispatcher_session: string,
  started_at: string,
) => ({
  id: ticket,
  ticket,
  dispatcher_session,
  started_at,
  elapsed_seconds: 0,
  row: "sol-high",
  worker_name: `agt_${ticket}`,
  workspace_name: `ws_${ticket}`,
  phase: "working",
  progress: {
    last: "$ test",
    at: null,
    commands: 3,
    files: 2,
    cost_usd: 0.12,
    session: null,
  },
});
test("live rows render the session's workers with their complete activity", () => {
  const nowMs = Temporal.Instant.from(
    "2026-10-31T12:01:10.289Z",
  ).epochMilliseconds;
  const parsed = Rows.safeParse([
    liveRow("first", "session", "2026-10-31T12:00:00Z"),
    liveRow("second", "session", "2026-10-31T12:00:30Z"),
    liveRow("other", "other", "2026-10-31T12:00:00Z"),
  ]);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const output = render(
    { ...base, liveAgxJobs: Result.ok(parsed.data) },
    { nowMs },
  );
  const plain = output.replaceAll(
    new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "gu"),
    "",
  );
  const lines = plain.split("\n").filter((line) => line.startsWith("sol-high"));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(
    /sol-high\s+1m10s\s+\$0\.12\s+first\s+│ working · \$ test · 3 cmd · 2 files/u,
  );
  expect(lines[1]).toMatch(
    /sol-high\s+0m40s\s+\$0\.12\s+second\s+│ working · \$ test · 3 cmd · 2 files/u,
  );
  expect(plain).not.toContain("tkt_other");
  expect(plain).toContain("+1 workers outside session");
  expect(plain).not.toMatch(/^Job:/mu);
  expect(dur(70.289)).toBe("1m10s");
});
test("live agx jobs survive a process scan timeout and count other sessions", () => {
  const rows = ["one", "two", "three", "four", "five"].map((ticket, i) => ({
    id: ticket,
    ticket,
    dispatcher_session: i < 3 ? "session" : "other",
    elapsed_seconds: 42,
  }));
  const output = render({ ...base, liveAgxJobs: Result.ok(rows) });
  for (const ticket of ["one", "two", "three"])
    expect(output).toContain(ticket);
  expect(output).toContain("+2 workers outside session");
});
test("owner retains usable rows with their age and expires them after ten minutes", async () => {
  const rows = [
    {
      id: "one",
      ticket: "one",
      dispatcher_session: "session",
      elapsed_seconds: 42,
    },
  ];
  const now = Temporal.Now.instant().epochMilliseconds;
  for (const age of [1_000, 42_000, 601_000]) {
    const snapshot = {
      schema: 1 as const,
      fields: {
        liveAgxJobs: {
          at: now - age,
          value: { value: rows },
          error: "timeout 30000ms",
        },
      },
    };
    const result = await ownerSources(Promise.resolve(snapshot)).liveAgxJobs();
    const fresh = age < 600_000;
    const expectedAge = age === 1_000 ? "0m43s" : "1m24s";
    expect(fresh ? result?.unwrapOr([]) : result?.isErr()).toStrictEqual(
      fresh ? rows : true,
    );
    expect(
      fresh
        ? render({
            ...base,
            liveAgxJobs: result,
            ownerAges: { liveAgxJobs: age },
          })
        : "",
    ).toContain(fresh ? expectedAge : "");
  }
  expect(
    (await ownerSources(Promise.resolve(undefined)).liveAgxJobs())?.isErr(),
  ).toBe(true);
});

test("run age advances independently of cache age", () => {
  const nowMs = Temporal.Instant.from("2026-10-31T12:00:40Z").epochMilliseconds;
  const row = {
    id: "one",
    ticket: "one",
    dispatcher_session: "session",
    elapsed_seconds: 20,
    started_at: "2026-10-31T12:00:00Z",
  };
  const parsed = Rows.safeParse([row]);
  expect(parsed.success && parsed.data[0]?.started_at).toBe(row.started_at);
  const frame = {
    ...base,
    liveAgxJobs: Result.ok([row]),
    ownerAges: { liveAgxJobs: 20_000 },
  };
  expect(render(frame, { nowMs })).toContain("0m40s");
  expect(
    render(
      { ...frame, liveAgxJobs: Result.ok([{ ...row, started_at: undefined }]) },
      { nowMs },
    ),
  ).toContain("0m40s");
  expect(
    render({ ...frame, ownerAges: { liveAgxJobs: 42_000 } }, { nowMs }),
  ).toContain("0m40s");
});

test("fake agx executable supplies live jobs independently of ps and times out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "statusline-agx-"));
  const path = join(dir, "agx");
  const originalPath = process.env["PATH"];
  const rows = ["one", "two", "three", "four", "five"].map((ticket, i) => ({
    id: ticket,
    ticket,
    dispatcher_session: i < 3 ? "session" : "other",
    elapsed_seconds: 42,
  }));
  await (async () => {
    await standIn(
      path,
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(rows)}'\n`,
    );
    process.env["PATH"] = `${dir}:${originalPath ?? ""}`;
    const frame = await buildDataframe(
      { cwd: "/tmp", sessionId: "session" },
      {
        sources: {
          liveAgxJobs: readAgxJobRuns,
        },
      },
    );
    const output = render(frame);
    expect(frame.liveAgxJobs?.isOk()).toBe(true);
    expect(frame.liveAgxJobs?.unwrapOr([])).toHaveLength(5);
    for (const ticket of ["one", "two", "three"])
      expect(output).toContain(ticket);
    expect(output).toContain("+2 workers outside session");
    await standIn(path, "#!/bin/sh\nexec /bin/sleep 3\n");
    const timeout = await readAgxJobRuns(50);
    expect(timeout.isErr()).toBe(true);
  })().finally(() => {
    if (originalPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });
}, 10000);

test("render omits the Job row for live agx results", () => {
  for (const liveAgxJobs of [
    undefined,
    Result.ok([]),
    Result.ok([
      {
        id: "one",
        ticket: "one",
        dispatcher_session: "session",
        elapsed_seconds: 42,
      },
    ]),
    Result.err(stale("fixture", "unavailable")),
  ]) {
    const plain = render({ ...base, liveAgxJobs }).replaceAll(
      new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "gu"),
      "",
    );
    expect(plain).not.toMatch(/^Job:/mu);
  }
});

// Sanitized from `agx worker ls --json --running` on agx 11.6.0: two running `agx worker run`
// workers under one dispatcher session. Paths and ticket names are placeholders.
const AGX_11_6_0_SESSION = "75f7601f-a75c-474f-8373-39c9776a5e18";
const agx116Listing = await Bun.file(
  new URL("./fixtures/agx-11.6.0-worker-ls.json", import.meta.url),
).text();

test("the agx 11.6.0 worker listing parses into live job rows for its session", () => {
  const decoded = jsonOf(Rows).safeParse(agx116Listing);
  expect(decoded.success).toBe(true);
  if (!decoded.success) return;
  expect(decoded.data).toHaveLength(2);
  for (const row of decoded.data) {
    expect(row.dispatcher_session).toBe(AGX_11_6_0_SESSION);
    expect(row.worker_name?.startsWith("agt_")).toBe(true);
    expect(row.phase).toBe("working");
  }
});

test("the agx 11.6.0 status envelope keeps its rows and session counts", () => {
  const decoded = jsonOf(z.array(z.unknown())).safeParse(agx116Listing);
  expect(decoded.success).toBe(true);
  if (!decoded.success) return;
  const parsed = AgxStatusSchema.safeParse({
    schema: 1,
    poll_after_ms: 60000,
    runs: {
      source: "current",
      captured_at: 1796140187315,
      age_s: 0,
      reason: null,
      rows: decoded.data,
      summary: {
        running: 2,
        unattributed: 0,
        sessions: { [AGX_11_6_0_SESSION]: { here: 2, other: 0 } },
        noSession: { here: 0, other: 2 },
      },
    },
    workspaces: null,
    findings: null,
    judgments: {
      by_session: {},
      repository: 0,
      land: 0,
      why: "repository scope unavailable; agx worker doctor",
    },
  });
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const snapshot = adaptAgxStatus(parsed.data);
  expect(snapshot.rows).toHaveLength(2);
  expect(snapshot.summary?.sessions[AGX_11_6_0_SESSION]).toStrictEqual({
    here: 2,
    other: 0,
  });
  expect(snapshot.runSource.kind).toBe("current");
});
