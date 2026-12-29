import { expect, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Fails the test by name; a call, so the expectation is not written inside a branch.
const failTest = (why: string): never => expect.unreachable(why);
// A value a test requires: its absence fails the test with this message.
const present = <T>(value: T | undefined, why: string): T =>
  value ?? failTest(why);

const makeAgents = () => [
  {
    agent: "codex",
    pane_id: "pane",
    tab_id: "tab",
    cwd: "/workspace/project",
    agent_session: { value: "stale" },
  },
];
import {
  FleetSessionSchema,
  parseFleetSession,
  readFleetSession,
  writeFleetSession,
  type FleetSessionRead,
} from "@dotfiles/shared/src/fleet-session.ts";
import { jsonOf } from "@dotfiles/shared/src/zod.ts";
import { readCodexNativeTitle } from "@dotfiles/shared/src/codex-native-title.ts";
import {
  nativeTitleCacheInputs,
  agentCpuCacheInput,
  claudeFooterShells,
  HERDR_MAX_METADATA_TOKENS,
  projectAgents,
  readAgentCpu,
  paneResourcePids,
} from "#src/herdr-projector.ts";
import u26Witness from "#tests/resource-u26.json" with { type: "json" };
import ambiguousPaneWitness from "#tests/resource-ambiguous-pane-1031.json" with { type: "json" };
import { AgentSchema } from "#src/herdr-projector.ts";
import ownerList from "#tests/owner-list-oct21.json" with { type: "json" };
import resourceV1 from "#tests/resource-schema1.json" with { type: "json" };
import resourceV2 from "#tests/resource-schema2.json" with { type: "json" };

const session = (overrides: Record<string, unknown> = {}) => ({
  schema: 1,
  session_id: "sid-1",
  vendor: "claude",
  name: "project-agt_abcd",
  model: "Opus 5.5",
  effort: "high",
  ctx: { tokens: 12000, pct: 40 },
  rate: { five_h_pct: 20, seven_d_pct: 30, resets: "2026-10-20T00:00:00Z" },
  cwd: "/workspace/project",
  pane_id: "pane-1",
  updated_at: "2026-10-19T00:00:00.000Z",
  ...overrides,
});

const fleetRead = (overrides: Record<string, unknown>): FleetSessionRead => {
  const parsed = FleetSessionSchema.safeParse(session(overrides));
  expect(parsed.success).toBe(true);
  return parsed.success ? parsed.data : { na: true, why: "invalid fixture" };
};

/** The token names one report updates: the entry after each `--token` or `--clear-token` flag. */
const tokenNamesOf = (report: string[]): string[] =>
  [...report.keys()]
    .filter(
      (i) =>
        i > 0 &&
        (report[i - 1] === "--token" || report[i - 1] === "--clear-token"),
    )
    .map((i) => (report[i] ?? "").split("=")[0] ?? "");

/**
 * Joins a pane's report chunks back into one call, so content assertions read a whole pane report.
 * Only a full chunk is continued, so separate reports stay separate; the widest-pane test asserts
 * the chunk sizes themselves.
 */
const mergeReports = (calls: string[][]): string[][] => {
  const merged: string[][] = [];
  for (const call of calls) {
    const previous = merged.at(-1);
    const continues =
      previous?.[1] === "report-metadata" &&
      call[1] === "report-metadata" &&
      previous[2] === call[2] &&
      previous.length === 5 + HERDR_MAX_METADATA_TOKENS * 2;
    if (continues) previous.push(...call.slice(5));
    else merged.push([...call]);
  }
  return merged;
};

const unit = (name: string) =>
  Bun.file(join(import.meta.dir, `../herdr-projector.${name}`)).text();

test("never renames tabs of non-vendor agents", async () => {
  const calls: string[][] = [];
  await projectAgents(
    [
      { agent: "btm", pane_id: "p1", tab_id: "t1" },
      { agent: "other", pane_id: "p2", tab_id: "t2" },
      { agent: "codex", pane_id: "p3", tab_id: "t3" },
    ],
    new Map(),
    (args) => {
      calls.push(args);
      return Promise.resolve(true);
    },
  );
  expect(
    calls.filter((args) => args[0] === "tab" && args[1] === "rename"),
  ).toStrictEqual([["tab", "rename", "t3", "codex · n/a(no session id)"]]);
});

test("u26 foreground PIDs attribute unresolved Codex and mismatched Claude sessions", async () => {
  const agents = [
    {
      agent: "claude",
      pane_id: "w9:p1N",
      tab_id: "a",
      agent_session: { value: "6efd25e3-9450-4bbc-a9ec-98cf243d5779" },
    },
    { agent: "codex", pane_id: "w9:p29", tab_id: "b" },
  ];
  const processes = new Map(Object.entries(u26Witness.processes));
  const pids = await paneResourcePids(
    agents,
    (pane) => Promise.resolve(JSON.stringify(processes.get(pane))),
    "",
  );
  const root = await mkdtemp(join(tmpdir(), "u26-resource-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  await mkdir(join(root, "dotfiles"));
  await Bun.write(
    join(root, "dotfiles", "agent-cpu.json"),
    JSON.stringify(u26Witness.snapshot),
  );
  const snapshot = await readAgentCpu(
    { XDG_STATE_HOME: root },
    Temporal.Instant.from(u26Witness.snapshot.at).epochMilliseconds,
  );
  const calls: string[][] = [];
  await projectAgents(
    agents,
    new Map(),
    (args) => {
      calls.push(args);
      return Promise.resolve(true);
    },
    new Map(),
    new Map(),
    new Map(),
    snapshot,
    pids,
  );
  // Row 3 at the default width: "cpu 73% · ram 1.8G · 0 wkr · ? sh" (33 columns) fits whole.
  expect(mergeReports(calls)[1]).toContain("ram=ram 1.8G");
  expect(mergeReports(calls)[1]).toContain("workers_off=0 wkr");
  expect(mergeReports(calls)[1]).toContain("shells_off=? sh");
  expect(mergeReports(calls)[1]).toContain("cpu_mid=cpu 73%");
  expect(mergeReports(calls)[3]).toContain("ram=ram 0.1G");
  expect(mergeReports(calls)[3]).toContain("workers_off=? wkr");
  expect(mergeReports(calls)[3]).toContain("shells_off=? sh");
  expect(mergeReports(calls)[3]).toContain("cpu_idle=cpu 0%");
});

test("foreground Claude ancestor wins over nested and other-pane Claude rows", async () => {
  const agents = [
    { agent: "claude", pane_id: "w9:p1N", tab_id: "same-tree" },
    { agent: "claude", pane_id: "w9:pOther", tab_id: "other-pane" },
  ];
  const processes = new Map(Object.entries(ambiguousPaneWitness.processes));
  const paneIds = await paneResourcePids(
    agents,
    (pane) => Promise.resolve(JSON.stringify(processes.get(pane))),
    ambiguousPaneWitness.parents,
  );
  const root = await mkdtemp(join(tmpdir(), "ambiguous-pane-resource-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  await mkdir(join(root, "dotfiles"), { recursive: true });
  await Bun.write(
    join(root, "dotfiles", "agent-cpu.json"),
    JSON.stringify(ambiguousPaneWitness.snapshot),
  );
  const snapshot = await readAgentCpu(
    { XDG_STATE_HOME: root },
    Temporal.Instant.from(ambiguousPaneWitness.snapshot.at).epochMilliseconds,
  );
  expect(snapshot).toBeDefined();
  const calls: string[][] = [];
  await projectAgents(
    agents,
    new Map(),
    (args) => {
      calls.push(args);
      return Promise.resolve(true);
    },
    new Map(),
    new Map(),
    new Map(),
    snapshot,
    paneIds,
  );
  const reports = calls.filter((args) => args[1] === "report-metadata");
  expect(mergeReports(reports)[0]).toContain("ram=ram 1.8G");
  expect(mergeReports(reports)[0]).toContain("workers_off=0 wkr");
  expect(mergeReports(reports)[0]).toContain("cpu_mid=cpu 73%");
  expect(mergeReports(reports)[1]).toContain("cpu_mid=cpu 88%");
  expect(
    mergeReports(reports)[1]?.some((arg) => arg.includes("ram 3.0G")),
  ).toBe(true);
});

test("fleet burst activations coalesce before reading without exhausting protective limits", async () => {
  const [service, path, timer] = await Promise.all([
    unit("service"),
    unit("path"),
    unit("timer"),
  ]);
  // A fixed pre-read window cannot be extended by a continuous stream of events.
  // systemd keeps a oneshot activating throughout ExecStartPre and ExecStart.
  expect(service).toContain("Type=oneshot");
  expect(service).toContain("ExecStartPre=/usr/bin/sleep 3\nExecStart=");
  expect(service).toContain("StartLimitIntervalSec=10s");
  expect(service).toContain("StartLimitBurst=5");
  // Even zero-cost projections can start at most four times in any ten seconds.
  const delay = Number(
    service.match(/^ExecStartPre=\/usr\/bin\/sleep (\d+)$/mu)?.[1],
  );
  const interval = Number(
    service.match(/^StartLimitIntervalSec=(\d+)s$/mu)?.[1],
  );
  const burst = Number(service.match(/^StartLimitBurst=(\d+)$/mu)?.[1]);
  expect(Math.floor(interval / delay) + 1).toBeLessThan(burst);
  expect(path).toContain("PathChanged=%t/fleet/sessions");
  expect(path).toContain("Unit=herdr-projector.service");
  expect(timer).toContain("OnUnitActiveSec=60s");
  expect(timer).toContain("Unit=herdr-projector.service");
});

test("shared fleet session atomically writes and reads schema 1", async () => {
  const root = await mkdtemp(join(tmpdir(), "fleet-session-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  const parsed = parseFleetSession(JSON.stringify(session()));
  const valid = FleetSessionSchema.safeParse(parsed);
  expect(valid.success).toBe(true);
  if (!valid.success) return;
  expect(
    (await writeFleetSession(valid.data, { XDG_RUNTIME_DIR: root })).isOk(),
  ).toBe(true);
  expect(
    await readFleetSession("sid-1", { XDG_RUNTIME_DIR: root }),
  ).toStrictEqual(valid.data);
  const disk = await readFile(
    join(root, "fleet", "sessions", "sid-1.json"),
    "utf8",
  );
  expect(jsonOf(FleetSessionSchema).safeParse(disk).data).toStrictEqual(
    valid.data,
  );
});

test("projects known identity metadata and labels unknown agents without model", async () => {
  const calls: string[][] = [];
  const agents = [
    {
      agent: "claude",
      pane_id: "pane-1",
      tab_id: "tab-1",
      agent_session: { value: "sid-1" },
      tokens: { rc: "🔗" },
    },
    {
      agent: "codex",
      pane_id: "pane-2",
      tab_id: "tab-2",
      agent_session: { value: "sid-2" },
    },
  ];
  const known = parseFleetSession(JSON.stringify(session()));
  const validKnown = FleetSessionSchema.safeParse(known);
  expect(validKnown.success).toBe(true);
  if (!validKnown.success) return;
  await projectAgents(
    agents,
    new Map<string, FleetSessionRead>([
      [validKnown.data.session_id, validKnown.data],
      [
        "sid-2",
        { na: true, why: "fleet session sid-2 is missing", kind: "missing" },
      ],
    ]),
    (args) => Promise.resolve(calls.push(args)).then(() => true),
  );
  expect(mergeReports(calls)[0]).toStrictEqual([
    "tab",
    "rename",
    "tab-1",
    "project-agt_abcd",
  ]);
  expect(mergeReports(calls)[1]).toContain("fullname=project-agt_abcd");
  expect(mergeReports(calls)[1]).toContain("model=Opus 5.5");
  expect(mergeReports(calls)[1]).toContain("effort=high");
  expect(mergeReports(calls)[1]).toContain("--clear-token");
  expect(mergeReports(calls)[1]).not.toContain("rc=rc?");
  expect(mergeReports(calls)[2]).toStrictEqual([
    "tab",
    "rename",
    "tab-2",
    "codex · n/a(no session file)",
  ]);
  expect(mergeReports(calls)[3]).toContain("model=");
});

test("rejects a Claude session for a Codex pane and clears its identity", async () => {
  const calls: string[][] = [];
  const parsedClaude = FleetSessionSchema.safeParse(session());
  expect(parsedClaude.success).toBe(true);
  if (!parsedClaude.success) return;
  await projectAgents(
    [
      {
        agent: "codex",
        pane_id: "pane-2",
        tab_id: "tab-2",
        agent_session: { value: "sid-1" },
      },
    ],
    new Map([["sid-1", parsedClaude.data]]),
    (args) => Promise.resolve(calls.push(args)).then(() => true),
  );
  expect(mergeReports(calls)[0]).toStrictEqual([
    "tab",
    "rename",
    "tab-2",
    "codex · n/a(no session id)",
  ]);
  expect(mergeReports(calls)[1]).toContain("model=");
  expect(mergeReports(calls)[1]).toContain("fleet_session_id=");
});

test("matches the Codex rollout only by Herdr's exact session id", async () => {
  const calls: string[][] = [];
  const parsedCodex = FleetSessionSchema.safeParse(
    session({
      vendor: "codex",
      session_id: "codex-thread",
      model: "gpt-6.1-sol",
    }),
  );
  expect(parsedCodex.success).toBe(true);
  if (!parsedCodex.success) return;
  await projectAgents(
    [
      {
        agent: "codex",
        pane_id: "pane-2",
        tab_id: "tab-2",
        agent_session: { value: "codex-thread" },
        cwd: "/workspace/project",
      },
      {
        agent: "codex",
        pane_id: "pane-3",
        tab_id: "tab-3",
        cwd: "/workspace/project",
      },
    ],
    new Map([["codex-thread", parsedCodex.data]]),
    (args) => Promise.resolve(calls.push(args)).then(() => true),
  );
  expect(mergeReports(calls)[1]).toContain("model=gpt-6.1-sol");
  expect(mergeReports(calls)[2]).toStrictEqual([
    "tab",
    "rename",
    "tab-3",
    "codex · n/a(no session id)",
  ]);
  expect(mergeReports(calls)[3]).toContain("model=");
  expect(mergeReports(calls)[3]).toContain("fleet_session_id=");
});

test("keeps unavailable labels within 40 characters", async () => {
  const calls: string[][] = [];
  await projectAgents(
    [
      {
        agent: "codex",
        pane_id: "pane-2",
        tab_id: "tab-2",
      },
    ],
    new Map(),
    (args) => Promise.resolve(calls.push(args)).then(() => true),
    new Map(),
    new Map(),
    new Map([
      ["pane-2", "a reason that is much longer than twenty characters"],
    ]),
  );
  const label = calls[0]?.[3] ?? "";
  expect(label.length).toBeLessThanOrEqual(40);
  expect(label).toBe("codex · n/a(a reason that is muc)");
});

test("missing session clears stale identity tokens and explains the missing file", async () => {
  const calls: string[][] = [];
  await projectAgents(
    [
      {
        agent: "codex",
        pane_id: "pane-2",
        tab_id: "tab-2",
        agent_session: { value: "stale-id" },
        tokens: {
          fleet_session_id: "stale-id",
          fullname: "example-skills-agt_0mr6",
          model: "Opus 5.5",
          effort: "medium",
          rc: "🔗",
        },
      },
    ],
    new Map([
      [
        "stale-id",
        {
          na: true,
          why: "fleet session stale-id is missing",
          kind: "missing",
        },
      ],
    ]),
    (args) => Promise.resolve(calls.push(args)).then(() => true),
  );
  expect(mergeReports(calls)[0]).toStrictEqual([
    "tab",
    "rename",
    "tab-2",
    "codex · n/a(no session file)",
  ]);
  expect(mergeReports(calls)[1]).toContain(
    "fullname=codex · n/a(no session file)",
  );
  expect(mergeReports(calls)[1]).toContain("model=");
  expect(mergeReports(calls)[1]).toContain("effort=");
  expect(mergeReports(calls)[1]).toContain("--clear-token");
  expect(mergeReports(calls)[1]).not.toContain("rc=rc?");
  expect(mergeReports(calls)[1]).toContain("fleet_session_id=");
});

test("agent CPU snapshot projects contract tokens and invalid snapshots clear them", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-cpu-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  const dir = join(root, "dotfiles");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "agent-cpu.json");
  const now = Temporal.Instant.from("2026-10-29T00:00:00Z").epochMilliseconds;
  const doc = {
    schema: 1,
    at: Temporal.Instant.fromEpochMilliseconds(now).toString(),
    window_ms: 2000,
    host: { cpu_pct: 100, cores: 4 },
    agx: "ok",
    unresolved_agents: [],
    sessions: [
      {
        session_id: "sid-1",
        vendor: "claude",
        pid: 1,
        cpu_pct: 75, // of one core, and 53 of its workers: on four cores 32% of the machine
        workers: { count: 2, cpu_pct: 53 },
      },
      {
        session_id: "sid-2",
        vendor: "codex",
        pid: 2,
        cpu_pct: 16,
        workers: { count: 0, cpu_pct: 0 },
      },
      {
        session_id: "sid-3",
        vendor: "codex",
        pid: 3,
        cpu_pct: 28,
        workers: null,
      },
    ],
    unowned: [
      { label: "orphan:foo", cpu_pct: 32 },
      { label: "bar.service", cpu_pct: 20 },
    ],
  };
  const env = { XDG_STATE_HOME: root, HOME: root };
  const parsed = ["sid-1", "sid-2", "sid-3"].map((id, i) =>
    FleetSessionSchema.safeParse(
      session({ session_id: id, vendor: i === 0 ? "claude" : "codex" }),
    ),
  );
  expect(parsed.every((row) => row.success)).toBe(true);
  const rows = parsed.flatMap((row) => (row.success ? [row.data] : []));
  const agents = rows.map((row, i) => ({
    agent: row.vendor,
    pane_id: `pane-${i}`,
    tab_id: `tab-${i}`,
    agent_session: { value: row.session_id },
  }));
  const allAgents = [
    ...agents,
    {
      agent: "btm",
      pane_id: "btm",
      tab_id: "btm",
      agent_session: { value: "" },
    },
  ];
  const report = async () => {
    const calls: string[][] = [];
    const snapshot = await readAgentCpu(env, now);
    await projectAgents(
      allAgents,
      new Map(rows.map((row) => [row.session_id, row])),
      (args) => {
        calls.push(args);
        return Promise.resolve(true);
      },
      new Map(),
      new Map(),
      new Map(),
      snapshot,
    );
    return calls.filter((args) => args[1] === "report-metadata");
  };
  await Bun.write(path, JSON.stringify(doc));
  const firstSnapshot = await readAgentCpu(env, now);
  const calls = await report();
  expect(mergeReports(calls)[0]).toContain("workers_on=2 wkr");
  expect(mergeReports(calls)[0]).toContain("shells_off=? sh");
  expect(mergeReports(calls)[0]).toContain("cpu_lo=cpu 32%");
  expect(mergeReports(calls)[1]).toContain("workers_off=0 wkr");
  expect(mergeReports(calls)[1]).toContain("cpu_idle=cpu 4%");
  await Bun.write(
    path,
    JSON.stringify({
      ...doc,
      sessions: doc.sessions.map((row) =>
        row.pid === 2 ? { ...row, workers: { count: 3, cpu_pct: 12 } } : row,
      ),
    }),
  );
  expect(mergeReports(await report())[1]).toContain("workers_on=3 wkr");
  expect(mergeReports(calls)[2]).toContain("workers_off=? wkr");
  expect(mergeReports(calls)[2]).toContain("cpu_idle=cpu 7%");
  expect(mergeReports(calls)[3]).toContain(
    "unowned=orphan:foo 8% · bar.service 5%",
  );
  await Bun.write(path, JSON.stringify({ ...doc, unowned: [] }));
  expect(mergeReports(await report())[3]).toContain("unowned");
  expect(agentCpuCacheInput(await readAgentCpu(env, now))).not.toBe(
    agentCpuCacheInput(firstSnapshot),
  );
  for (const bad of [
    "not json",
    JSON.stringify({ ...doc, schema: 2 }),
    JSON.stringify({
      ...doc,
      at: Temporal.Instant.fromEpochMilliseconds(now - 180_001).toString(),
    }),
  ]) {
    await Bun.write(path, bad);
    const result = mergeReports(await report());
    expect(result[0]).toContain("ram=cpu ?");
    expect(result[0]).toContain("workers_off=? wkr");
    expect(result[0]).toContain("shells_off=? sh");
    for (const name of ["cpu_idle", "cpu_lo", "cpu_mid", "cpu_hi"])
      expect(result[0]?.join(" ")).toContain(`--clear-token ${name}`);
    expect(result[0]?.some((arg) => /^cpu_\w+=/u.test(arg))).toBe(false);
    expect(result[3]).toContain("unowned");
    expect(result[3]).toContain("--clear-token");
  }
  expect(
    await readAgentCpu(
      { XDG_STATE_HOME: join(root, "missing"), HOME: root },
      now,
    ),
  ).toBeUndefined();
  await Bun.write(
    path,
    JSON.stringify({
      ...doc,
      at: Temporal.Instant.fromEpochMilliseconds(now - 180_000).toString(),
    }),
  );
  expect(await readAgentCpu(env, now)).toBeDefined();
});

test("resource fixtures preserve CPU and project memory sums or clear absent tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-resource-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  await mkdir(join(root, "dotfiles"));
  const path = join(root, "dotfiles", "agent-cpu.json");
  const now = Temporal.Instant.from(resourceV1.at).epochMilliseconds;
  const parsedIdentity = FleetSessionSchema.safeParse(session());
  expect(parsedIdentity.success).toBe(true);
  const identity = present(
    parsedIdentity.success ? parsedIdentity.data : undefined,
    "fixture identity did not parse",
  );
  const agent = {
    agent: "claude",
    pane_id: "pane",
    tab_id: "tab",
    agent_session: { value: "sid-1" },
  };
  const report = async (doc: unknown) => {
    await Bun.write(path, JSON.stringify(doc));
    const snapshot = await readAgentCpu({ XDG_STATE_HOME: root }, now);
    const calls: string[][] = [];
    await projectAgents(
      [agent],
      new Map([["sid-1", identity]]),
      (args) => {
        calls.push(args);
        return Promise.resolve(true);
      },
      new Map(),
      new Map(),
      new Map(),
      snapshot,
    );
    return { snapshot, args: mergeReports(calls)[1] ?? [] };
  };
  const v1 = await report(resourceV1);
  expect(v1.snapshot?.schema).toBe(1);
  expect(v1.args).toContain("workers_on=2 wkr");
  expect(v1.args).toContain("shells_off=? sh");
  expect(v1.args).toContain("cpu_lo=cpu 32%");
  expect(v1.args).toContain("--clear-token");
  expect(v1.args).toContain("ram");
  expect(v1.args).toContain("vram");
  const v2 = await report(resourceV2);
  expect(v2.snapshot?.schema).toBe(2);
  // vram 0.5G is reported here: the full row is 43 columns, which fits the 44-column default, so
  // vram is kept. The row is "cpu 32% · ram 1.2G vram 0.5G · 2 wkr · ? sh".
  expect(v2.args).toContain("ram=ram 1.2G vram 0.5G");
  expect(v2.args).toContain("workers_on=2 wkr");
  expect(v2.args).toContain("shells_off=? sh");
  expect(v2.args).toContain("cpu_lo=cpu 32%");
  expect(agentCpuCacheInput(v2.snapshot)).not.toBe(
    agentCpuCacheInput(v1.snapshot),
  );
  const row = present(resourceV2.sessions[0], "missing fixture session");
  for (const [vram, workers] of [
    [null, null],
    [0, { ...row.workers, vram_bytes: 0 }],
    [123, { ...row.workers, vram_bytes: null }],
  ] as const) {
    const result = await report({
      ...resourceV2,
      sessions: [{ ...row, vram_bytes: vram, workers }],
    });
    expect(result.args).toContain("vram");
    expect(result.args).toContain("--clear-token");
  }
  const noWorkers = await report({
    ...resourceV2,
    sessions: [{ ...row, workers: null }],
  });
  // Same width rule as above: "cpu 32% · ram 1.0G vram 0.5G · ? wkr · ? sh" is 44 columns and fits.
  expect(noWorkers.args).toContain("ram=ram 1.0G vram 0.5G");
  expect(noWorkers.args).toContain("workers_off=? wkr");
  expect(noWorkers.args).toContain("shells_off=? sh");
  const zero = await report({
    ...resourceV2,
    sessions: [{ ...row, ram_bytes: 0, vram_bytes: 0, workers: null }],
  });
  expect(zero.args.some((arg) => arg.includes("ram <0.1G"))).toBe(true);
  expect(zero.args).toContain("vram");
  expect(zero.args).toContain("--clear-token");
});

const footerThread = "01a15424-5f6d-7ce0-9244-eb632a37f579";
const nextThread = "01a15424-5f6d-7ce0-9244-eb632a37f580";
const footer = (id = footerThread) =>
  `› Ask Codex to do anything\n\n  ${id} · GPT-6.1-Sol medium · ~/project · Working\n  ← for agents · ? for shortcuts\n`;

import {
  bindNativeCodexFooters,
  nativeFooterId,
  nativeFooterObservation,
} from "#src/herdr-projector.ts";
import { readCodexNativeSession } from "@dotfiles/shared/src/fleet-session.ts";

type NativeTitleBindings = NonNullable<
  Parameters<typeof bindNativeCodexFooters>[4]
>;
type KnownNativeTitle = Extract<
  Awaited<ReturnType<typeof readCodexNativeTitle>>,
  { kind: "known" }
>;

test("native footer requires complete status row at viewport bottom and exact shortcuts", () => {
  expect(nativeFooterId(footer())).toBe(footerThread);
  for (const text of [
    `The session is ${footerThread}`,
    `${footerThread}\n← for agents · ? for shortcuts`,
    footer().replace(" · Working", ""),
    footer().replace("← for agents · ? for shortcuts", ""),
    `${footer()}conversation continues`,
    `${footer(footerThread).split("\n")[2]}\n${footer(nextThread)}`,
    footer().replace("GPT-6.1-Sol", "Claude"),
  ])
    expect(nativeFooterId(text)).toBeUndefined();
  expect(nativeFooterId(`prose UUID ${nextThread}\n${footer()}`)).toBe(
    footerThread,
  );
});

async function nativeFixture() {
  const root = await mkdtemp(join(tmpdir(), "native-footer-"));
  const dir = join(root, "sessions", "2026", "10", "19");
  await mkdir(dir, { recursive: true });
  const env = { CODEX_HOME: root, XDG_RUNTIME_DIR: root, HOME: "/workspace" };
  const rollout = async (
    id: string,
    overrides: Record<string, unknown> = {},
    suffix = "",
  ) => {
    const path = join(dir, `rollout-${suffix}-${id}.jsonl`);
    await Bun.write(
      path,
      [
        {
          type: "session_meta",
          payload: {
            id,
            cwd: "/workspace/project",
            originator: "Codex Desktop",
            ...overrides,
          },
        },
        {
          type: "turn_context",
          payload: { model: "gpt-6.1-sol", effort: "medium" },
        },
        {
          type: "event_msg",
          payload: {
            type: "thread_settings_applied",
            thread_settings: { model: "gpt-6-astra", reasoning_effort: "high" },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    return path;
  };
  return {
    root,
    dir,
    env,
    rollout,
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

async function writeNativeTitleIndex(
  fixture: Awaited<ReturnType<typeof nativeFixture>>,
  id: string,
  title: string,
  updatedAt = "2026-10-21T00:00:00.000Z",
) {
  await Bun.write(
    join(fixture.root, "session_index.jsonl"),
    `${JSON.stringify({ id, thread_name: title, updated_at: updatedAt })}\n`,
  );
}

test("bound native title is the Codex projected label; fleet name stays the identity", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  await writeNativeTitleIndex(fixture, footerThread, "レビュー 🧭");
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    pane_id: "pane",
    name: "canonical-agt_abcd",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);

  const agents = makeAgents();
  const calls: string[][] = [];
  const titles: NativeTitleBindings = new Map();
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer()),
    apply,
    fixture.env,
    titles,
  );
  expect(titles.get("pane")).toMatchObject({
    sessionId: footerThread,
    title: { kind: "known", displayTitle: "レビュー 🧭" },
  });
  await projectAgents(agents, sessions, apply, titles);
  expect(mergeReports(calls)[1]).toStrictEqual([
    "tab",
    "rename",
    "tab",
    "レビュー 🧭",
  ]);
  expect(mergeReports(calls)[2]).toContain("fullname=レビュー 🧭");
  expect(calls.flat()).not.toContain("canonical-agt_abcd");
  expect(await readFleetSession(footerThread, fixture.env)).toMatchObject({
    name: "canonical-agt_abcd",
    session_id: footerThread,
  });
});

test("Codex with a known fleet name but no bound native title projects the fleet name", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  await writeNativeTitleIndex(fixture, footerThread, "unbound title");
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    pane_id: "pane",
    name: "canonical-agt_abcd",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);

  // No footer observation binds the title to this pane, so no title is projected.
  const agents = makeAgents();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = new Map([
    [
      "stale",
      fleetRead(
        session({
          vendor: "codex",
          session_id: "stale",
          pane_id: "pane",
          name: "canonical-agt_abcd",
        }),
      ),
    ],
  ]);
  await projectAgents(agents, sessions, apply, new Map());
  expect(calls).toContainEqual(["tab", "rename", "tab", "canonical-agt_abcd"]);
  expect(calls.flat()).toContain("fullname=canonical-agt_abcd");
  expect(calls.flat()).not.toContain("unbound title");
  expect(calls.flat()).not.toContain("fullname=codex · n/a(no session id)");
});

test("Codex with an unavailable title and known fleet name projects the fleet name", async () => {
  const agents = makeAgents();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = new Map([
    [
      "stale",
      fleetRead(
        session({
          vendor: "codex",
          session_id: "stale",
          pane_id: "pane",
          name: "canonical-agt_abcd",
        }),
      ),
    ],
  ]);
  await projectAgents(agents, sessions, apply, new Map());
  expect(calls).toContainEqual(["tab", "rename", "tab", "canonical-agt_abcd"]);
  expect(calls.flat()).toContain("fullname=canonical-agt_abcd");
});

test("Codex with no title and no fleet name projects the unavailable label", async () => {
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  await projectAgents(makeAgents(), new Map(), apply, new Map());
  expect(calls).toContainEqual([
    "tab",
    "rename",
    "tab",
    "codex · n/a(no session id)",
  ]);
});

test("Claude projection keeps the fleet name as its label", async () => {
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = new Map([
    [
      "sid-claude",
      fleetRead(
        session({
          session_id: "sid-claude",
          vendor: "claude",
          pane_id: "pane",
          name: "claude-agt_1234",
        }),
      ),
    ],
  ]);
  await projectAgents(
    [
      {
        agent: "claude",
        pane_id: "pane",
        tab_id: "tab",
        agent_session: { value: "sid-claude" },
      },
    ],
    sessions,
    apply,
    new Map(),
  );
  expect(calls).toContainEqual(["tab", "rename", "tab", "claude-agt_1234"]);
  expect(calls.flat()).toContain("fullname=claude-agt_1234");
});

test("native title is the Codex projection fallback when fleet name is unavailable", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  await writeNativeTitleIndex(fixture, footerThread, "レビュー 🧭");
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    pane_id: "pane",
    name: { na: true, why: "fleet name unavailable" },
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);

  const agents = makeAgents();
  const calls: string[][] = [];
  const titles: NativeTitleBindings = new Map();
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer()),
    apply,
    fixture.env,
    titles,
  );
  expect(titles.get("pane")).toMatchObject({
    sessionId: footerThread,
    title: { kind: "known", displayTitle: "レビュー 🧭" },
  });
  await projectAgents(agents, sessions, apply, titles);
  expect(mergeReports(calls)[1]).toStrictEqual([
    "tab",
    "rename",
    "tab",
    "レビュー 🧭",
  ]);
  expect(mergeReports(calls)[2]).toContain("fullname=レビュー 🧭");
});

test("registration-only identity cannot create a native title binding", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  await writeNativeTitleIndex(fixture, footerThread, "unbound title");
  const agents = [
    {
      agent: "codex",
      pane_id: "pane",
      tab_id: "tab",
      agent_session: {
        source: "herdr:codex",
        kind: "id",
        agent: "codex",
        value: footerThread,
      },
    },
  ];
  const titles: NativeTitleBindings = new Map();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve("no native footer"),
    apply,
    fixture.env,
    titles,
  );
  expect(titles.size).toBe(0);
  await projectAgents(agents, sessions, apply, titles);
  expect(calls.some((args) => args.includes("unbound title"))).toBe(false);
});

test("footer switch during native title I/O discards the pending label", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  await writeNativeTitleIndex(fixture, footerThread, "must be discarded");
  let visible = footer();
  const titles: NativeTitleBindings = new Map();
  const agents = makeAgents();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const readTitle = async (
    id: string,
    env: NodeJS.ProcessEnv = process.env,
  ) => {
    const result = await readCodexNativeTitle(id, env);
    visible = footer(nextThread);
    return result;
  };
  await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(visible),
    apply,
    fixture.env,
    titles,
    readTitle,
  );
  expect(titles.size).toBe(0);
  expect(await readFleetSession(footerThread, fixture.env)).toMatchObject({
    na: true,
  });
  expect(calls.some((args) => args.includes("--agent-session-id"))).toBe(true);
});

test("unavailable native title keeps the fleet name in projection", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  await writeNativeTitleIndex(fixture, footerThread, "previous title");
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    pane_id: "pane",
    name: "canonical-agt_abcd",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);
  const agents = makeAgents();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const knownTitles: NativeTitleBindings = new Map();
  const known = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer()),
    apply,
    fixture.env,
    knownTitles,
  );
  await projectAgents(agents, known, apply, knownTitles);
  expect(mergeReports(calls).at(-2)).toStrictEqual([
    "tab",
    "rename",
    "tab",
    "previous title",
  ]);
  expect(mergeReports(calls).at(-1)).toContain("fullname=previous title");
  expect(mergeReports(calls).at(-1)).not.toContain(
    "fullname=canonical-agt_abcd",
  );
  const beforeUnavailable = calls.length;

  await Bun.write(
    join(fixture.root, "session_index.jsonl"),
    `${JSON.stringify({
      id: nextThread,
      thread_name: "other",
      updated_at: "2026-10-21T00:00:00.000Z",
    })}\n`,
  );
  const unavailableTitles: NativeTitleBindings = new Map();
  const unavailable = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer()),
    apply,
    fixture.env,
    unavailableTitles,
  );
  expect(unavailableTitles.get("pane")).toMatchObject({
    title: { kind: "unavailable" },
  });
  await projectAgents(agents, unavailable, apply, unavailableTitles);
  const afterUnavailable = mergeReports(calls.slice(beforeUnavailable));
  expect(afterUnavailable.at(-2)).toStrictEqual([
    "tab",
    "rename",
    "tab",
    "canonical-agt_abcd",
  ]);
  expect(afterUnavailable.at(-1)).toContain("fullname=canonical-agt_abcd");
  expect(afterUnavailable.flat()).not.toContain("previous title");
});

const title = (
  overrides: Partial<KnownNativeTitle> = {},
): KnownNativeTitle => ({
  kind: "known",
  sessionId: footerThread,
  displayTitle: "thread one",
  sourceUpdatedAt: "2026-10-21T00:00:00.000Z",
  observedAt: "2026-10-21T00:00:01.000Z",
  ...overrides,
});

const inputs = (result: KnownNativeTitle) => {
  const titles: NativeTitleBindings = new Map([
    ["pane", { sessionId: footerThread, title: result }],
  ]);
  return JSON.stringify(nativeTitleCacheInputs(titles));
};

test("native title cache inputs react to source changes but ignore observation time", () => {
  const baseline = inputs(title());
  expect(
    inputs(
      title({
        observedAt: "2026-10-21T00:01:00.000Z",
      }),
    ),
  ).toBe(baseline);
  expect(inputs(title({ displayTitle: "thread renamed" }))).not.toBe(baseline);
  expect(
    inputs(
      title({
        sourceUpdatedAt: "2026-10-21T00:02:00.000Z",
      }),
    ),
  ).not.toBe(baseline);
});

test("native footer validates exact rollout then reports identity and normal fleet metadata", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  const agents = [
    {
      agent: "codex",
      pane_id: "pane",
      tab_id: "tab",
      cwd: "/workspace/project",
      agent_session: { value: "stale" },
    },
  ];
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer()),
    apply,
    fixture.env,
  );
  expect(calls).toStrictEqual([
    [
      "pane",
      "report-agent-session",
      "pane",
      "--source",
      "herdr:codex",
      "--agent",
      "codex",
      "--agent-session-id",
      footerThread,
    ],
  ]);
  expect(await readFleetSession(footerThread, fixture.env)).toMatchObject({
    model: "GPT-6.1-Sol",
    effort: "medium",
    session_id: footerThread,
  });
  await projectAgents(agents, sessions, apply);
  expect(mergeReports(calls).at(-1)).toContain(
    `fleet_session_id=${footerThread}`,
  );
  expect(mergeReports(calls).at(-1)).toContain("model=GPT-6.1-Sol");
  await fixture.rollout(nextThread);
  const next = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer(nextThread)),
    apply,
    fixture.env,
  );
  await projectAgents(agents, next, apply);
  expect(agents[0]?.agent_session.value).toBe(nextThread);
  expect(mergeReports(calls).at(-1)).toContain(
    `fleet_session_id=${nextThread}`,
  );
  const missing = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve("missing footer"),
    apply,
    fixture.env,
  );
  await projectAgents(agents, missing, apply);
  expect(agents[0]?.agent_session).toBeUndefined();
  expect(mergeReports(calls).at(-1)).toContain("fleet_session_id=");
});

test("footer mismatch, ambiguity, and read-time session switch cannot report a native identity", async () => {
  await using fixture = await nativeFixture();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  for (const overrides of [
    { id: nextThread },

    { originator: "Claude Code" },
    { session_id: nextThread },
  ]) {
    await fixture.rollout(footerThread, overrides);
    const agents = makeAgents();
    expect(
      (
        await bindNativeCodexFooters(
          agents,
          () => Promise.resolve(footer()),
          apply,
          fixture.env,
        )
      ).size,
    ).toBe(0);
    expect(agents[0]?.agent_session).toBeUndefined();
  }
  await fixture.rollout(footerThread);
  let reads = 0;
  expect(
    (
      await bindNativeCodexFooters(
        makeAgents(),
        () =>
          Promise.resolve(footer(reads++ === 0 ? footerThread : nextThread)),
        apply,
        fixture.env,
      )
    ).size,
  ).toBe(0);
  await fixture.rollout(footerThread, {}, "duplicate");
  expect(
    (
      await bindNativeCodexFooters(
        makeAgents(),
        () => Promise.resolve(footer()),
        apply,
        fixture.env,
      )
    ).size,
  ).toBe(0);
  expect(calls.length).toBe(5);
  expect(calls.every((args) => !args.includes("--agent-session-id"))).toBe(
    true,
  );
});

test("Claude identity is excluded from footer reads and native reports", async () => {
  const agents = [
    {
      agent: "claude",
      pane_id: "pane",
      tab_id: "tab",
      agent_session: { value: "claude-id" },
    },
  ];
  const calls: string[][] = [];
  let reads = 0;
  await bindNativeCodexFooters(
    agents,
    () => {
      reads++;
      return Promise.resolve(footer());
    },
    (args) => {
      calls.push(args);
      return Promise.resolve(true);
    },
  );
  expect(reads).toBe(0);
  expect(calls).toStrictEqual([]);
  expect(agents[0]?.agent_session.value).toBe("claude-id");
});

test("bounded exact rollout reads do not inherit stale fleet model when tail has no settings", async () => {
  await using fixture = await nativeFixture();
  const path = await fixture.rollout(footerThread);
  const parsedSeed = FleetSessionSchema.safeParse(
    session({ vendor: "codex", session_id: footerThread, model: "stale" }),
  );
  expect(parsedSeed.success).toBe(true);
  if (!parsedSeed.success) return;
  const seed = parsedSeed.data;
  await Bun.write(
    path,
    (await Bun.file(path).text()) +
      JSON.stringify({
        type: "response_item",
        payload: "x".repeat(512 * 1024),
      }) +
      "\n",
  );
  const result = await readCodexNativeSession(seed, fixture.env, path);
  expect(result).toMatchObject({
    session_id: footerThread,
    model: { na: true },
    effort: { na: true },
  });
  await Bun.write(path, "x".repeat(256 * 1024));
  expect(await readCodexNativeSession(seed, fixture.env, path)).toMatchObject({
    na: true,
  });
});

const tokenCountEvent = (tokens: number) =>
  JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { total_tokens: tokens },
        model_context_window: 828400,
      },
    },
  });

test("native context uses the latest complete token count of the exact rollout", async () => {
  await using fixture = await nativeFixture();
  const path = await fixture.rollout(footerThread);
  const parsed = FleetSessionSchema.safeParse(
    session({ vendor: "codex", session_id: footerThread }),
  );
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  await Bun.write(
    path,
    (await Bun.file(path).text()) +
      tokenCountEvent(1000) +
      "\n" +
      tokenCountEvent(165680) +
      "\n" +
      JSON.stringify({
        type: "response_item",
        payload: "x".repeat(512 * 1024),
      }) +
      "\n" +
      tokenCountEvent(700000).slice(0, -2),
  );
  expect(
    await readCodexNativeSession(parsed.data, fixture.env, path),
  ).toMatchObject({ ctx: { tokens: 165680, window: 828400, pct: 20 } });
});

test("native footer retains model and effort only from the same complete observation", () => {
  expect(nativeFooterObservation(footer())).toStrictEqual({
    id: footerThread,
    model: "GPT-6.1-Sol",
    effort: "medium",
    cwd: "~/project",
    state: "Working",
  });
  expect(
    nativeFooterObservation(footer().replace("GPT-6.1-Sol ", "")),
  ).toBeUndefined();
  expect(
    nativeFooterObservation(footer().replace(" medium", "")),
  ).toBeUndefined();
});

test("identical footer projections preserve fleet file inode, content, timestamp and existing observations", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    pane_id: "pane",
    model: "old-model",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);
  const agents = makeAgents();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const read = () => Promise.resolve(footer());
  const first = await bindNativeCodexFooters(agents, read, apply, fixture.env);
  await projectAgents(agents, first, apply);
  const path = join(fixture.root, "fleet", "sessions", `${footerThread}.json`);
  await using original = await open(path, "r");
  const before = await original.stat({ bigint: true });
  const content = await readFile(path, "utf8");
  const observed = await readFleetSession(footerThread, fixture.env);
  expect(observed).toMatchObject({
    name: prior.name,
    ctx: { na: true, why: "no native token count" },
    rate: prior.rate,
    model: "GPT-6.1-Sol",
    effort: "medium",
  });
  const second = await bindNativeCodexFooters(agents, read, apply, fixture.env);
  await projectAgents(agents, second, apply);
  const after = await stat(path, { bigint: true });
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeNs).toBe(before.mtimeNs);
  expect(await readFile(path, "utf8")).toBe(content);
  expect(second.get(footerThread)).toStrictEqual(first.get(footerThread));
  const changed = footer().replace("GPT-6.1-Sol medium", "GPT-6-Astra high");
  const third = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(changed),
    apply,
    fixture.env,
  );
  await projectAgents(agents, third, apply);
  expect((await stat(path, { bigint: true })).ino).not.toBe(before.ino);
  expect(third.get(footerThread)).toMatchObject({
    model: "GPT-6-Astra",
    effort: "high",
    ctx: { na: true, why: "no native token count" },
    rate: prior.rate,
  });
  expect(mergeReports(calls).at(-1)).toContain("model=GPT-6-Astra");
});

test("owner's long rollout displays verified native GPT-6.1-Sol medium without tail settings", async () => {
  await using fixture = await nativeFixture();
  const cwd = "/home/fuyu/dotfiles";
  const path = await fixture.rollout(footerThread, { cwd });
  await Bun.write(
    path,
    (await Bun.file(path).text()) +
      JSON.stringify({
        type: "response_item",
        payload: "x".repeat(512 * 1024),
      }) +
      "\n",
  );
  const agents = [{ agent: "codex", pane_id: "wK:pY", tab_id: "tab", cwd }];
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const observed = footer().replace("~/project", "~/dotfiles");
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(observed),
    apply,
    { ...fixture.env, HOME: "/home/fuyu" },
  );
  expect(sessions.get(footerThread)).toMatchObject({
    session_id: footerThread,
    model: "GPT-6.1-Sol",
    effort: "medium",
    cwd,
  });
  await projectAgents(agents, sessions, apply);
  expect(mergeReports(calls).at(-1)).toContain("model=GPT-6.1-Sol");
  expect(mergeReports(calls).at(-1)).toContain("effort=medium");
});

test("same-thread model, effort, cwd or state changes during validation cannot bind a pane", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  for (const changed of [
    footer().replace("GPT-6.1-Sol", "GPT-6-Astra"),
    footer().replace(" medium", " high"),
    footer().replace("~/project", "~/different"),
    footer().replace("Working", "Idle"),
    footer().replace(" medium", ""),
  ]) {
    let reads = 0;
    const agents = makeAgents();
    const result = await bindNativeCodexFooters(
      agents,
      () => Promise.resolve(reads++ === 0 ? footer() : changed),
      apply,
      fixture.env,
    );
    expect(result.size).toBe(0);
    expect(agents[0]?.agent_session).toBeUndefined();
  }
  expect(calls.every((args) => !args.includes("--agent-session-id"))).toBe(
    true,
  );
  expect(await readFleetSession(footerThread, fixture.env)).toMatchObject({
    na: true,
  });
});

test("footer switch while native report is pending cannot persist stale fleet observations", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  let displayed = footer();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    if (args.includes("--agent-session-id")) displayed = footer(nextThread);
    return Promise.resolve(true);
  };
  const agents = makeAgents();
  const result = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(displayed),
    apply,
    fixture.env,
  );
  expect(result.size).toBe(0);
  expect(agents[0]?.agent_session).toBeUndefined();
  expect(mergeReports(calls).at(-1)).toStrictEqual([
    "pane",
    "report-agent-session",
    "pane",
    "--source",
    "herdr:codex",
    "--agent",
    "codex",
  ]);
  expect(await readFleetSession(footerThread, fixture.env)).toMatchObject({
    na: true,
  });
});

const nativeShortcuts = "← for agents · ? for shortcuts";
const nativeWarning = `${nativeShortcuts}                          ⚠ 1 warning · f2 to view`;
const nativeSelection =
  "New activity · Earlier messages available.  ^c copy · enter copy & follow · esc clear";
const nativeSelectionWithoutEarlier =
  "New activity · ^c copy · enter copy & follow · esc clear";
const liveFooterWitnesses = [
  {
    pane: "w9:p1B",
    id: "01a15704-c5a0-71d0-89c6-c9cebede0a1a",
    cwd: "~/Workspace/example-learner",
    model: "GPT-6.1-Sol",
    state: "Ready",
    controls: nativeShortcuts,
  },
  {
    pane: "wK:pY",
    id: footerThread,
    cwd: "~/dotfiles",
    model: "GPT-6.1-Sol",
    state: "Working",
    controls: nativeShortcuts,
  },
  {
    pane: "wS:pB",
    id: "01a14c81-208c-7910-8f3a-5ba99d58cd0b",
    cwd: "~/Workspace/example-app",
    model: "GPT-6.1-Sol",
    state: "Ready",
    controls: nativeSelection,
  },
  {
    pane: "wW:p4",
    id: "01a15a6e-48ec-78a0-a662-17e7e984e19f",
    cwd: "~/Workspace/example-app",
    model: "GPT-6.1-Sol",
    state: "Ready",
    controls: nativeSelectionWithoutEarlier,
  },
  {
    pane: "wX:p2",
    id: "01a149f4-46fc-7e70-90eb-1031f5666b61",
    cwd: "~/Workspace/example-skills",
    model: "GPT-6.1-Sol",
    state: "Ready",
    controls: nativeWarning,
  },
  {
    pane: "wY:p3",
    id: "01a15444-ce40-7052-b5e9-d5ec23ce5a4a",
    cwd: "~/Workspace/example-records-v2",
    model: "GPT-6.1-Sol",
    state: "Ready",
    controls: nativeShortcuts,
  },
  {
    pane: "wZ:p1",
    id: "01a14aa8-a8bd-7520-a062-ad2fec436099",
    cwd: "/mnt/g/my drive/fuyu  sktn/personal-drive",
    model: "GPT-6.1-Sol",
    state: "Ready",
    controls: nativeShortcuts,
  },
  {
    pane: "w0:p1",
    id: "01a14c5e-e08b-7963-8741-4a1beedcf84a",
    cwd: "~/Workspace/example-app",
    model: "GPT-6-Luna",
    state: "Ready",
    controls: nativeShortcuts,
  },
];

// Acceptance witnesses live only in fixtures; production resolves each explicitly displayed ID.
test("seven native witnesses bind Ready, warning and selection variants and repeat without fleet writes", async () => {
  await using fixture = await nativeFixture();
  const env = { ...fixture.env, HOME: "/home/fuyu" };
  for (const witness of liveFooterWitnesses) {
    const cwd = witness.cwd.replace(/^~\//u, `${env.HOME}/`);
    await fixture.rollout(witness.id, { cwd });
    const observed = `\n  ${witness.id} · ${witness.model} medium · ${witness.cwd} · ${witness.state}\n  ${witness.controls}\n`;
    const agents = [
      {
        agent: "codex",
        pane_id: witness.pane,
        tab_id: "tab",
        cwd: "/old/shell/alias",
      },
    ];
    const calls: string[][] = [];
    const apply = (args: string[]) => {
      calls.push(args);
      return Promise.resolve(true);
    };
    let reads = 0;
    const read = () => {
      reads++;
      return Promise.resolve(observed);
    };
    const first = await bindNativeCodexFooters(agents, read, apply, env);
    expect(reads).toBe(3);
    expect(first.get(witness.id)).toMatchObject({
      session_id: witness.id,
      cwd,
      model: witness.model,
      effort: "medium",
    });
    await projectAgents(agents, first, apply);
    expect(mergeReports(calls).at(-1)).toContain(`model=${witness.model}`);
    expect(mergeReports(calls).at(-1)).toContain("effort=medium");
    const path = join(fixture.root, "fleet", "sessions", `${witness.id}.json`);
    await using original = await open(path, "r");
    const before = await original.stat({ bigint: true });
    const content = await readFile(path, "utf8");
    const second = await bindNativeCodexFooters(agents, read, apply, env);
    expect(second.get(witness.id)).toStrictEqual(first.get(witness.id));
    const after = await stat(path, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(await readFile(path, "utf8")).toBe(content);
    // Native control variants never waive exact metadata ID/vendor verification.
    await fixture.rollout(witness.id, { id: nextThread });
    expect((await bindNativeCodexFooters(agents, read, apply, env)).size).toBe(
      0,
    );
  }
});

test("native controls reject extra prose, partial warnings and partial selection rows", () => {
  for (const controls of [
    `${nativeShortcuts} prose ${nextThread}`,
    `${nativeWarning} extra`,
    `${nativeShortcuts} ⚠ 1 warning`,
    `${nativeShortcuts} f2 to view`,
    `${nativeSelection} extra`,
    "^c copy · enter copy & follow · esc clear",
    "New activity · Earlier messages available.",
  ]) {
    const observed = footer()
      .replace("Working", "Ready")
      .replace(nativeShortcuts, controls);
    expect(nativeFooterObservation(observed)).toBeUndefined();
  }
  expect(
    nativeFooterObservation(
      `The session ID is ${footerThread}\n${nativeSelection}`,
    ),
  ).toBeUndefined();
});

import { symlink } from "node:fs/promises";

test("fallback cwd requires verified equivalence while native runtime cwd ignores stale shell alias", async () => {
  await using fixture = await nativeFixture();
  const actual = join(fixture.root, "actual");
  const alias = join(fixture.root, "alias");
  await mkdir(actual);
  await symlink(actual, alias, "dir");
  await fixture.rollout(footerThread, { cwd: actual });
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    cwd: actual,
    pane_id: "pane",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);
  const observed = footer()
    .replace("~/project", alias)
    .replace("Working", "Ready");
  const agents = [
    {
      agent: "codex",
      pane_id: "pane",
      tab_id: "tab",
      cwd: "/stale/shell/path",
    },
  ];
  const calls: string[][] = [];
  const apply = (args: string[]) =>
    Promise.resolve(calls.push(args)).then(() => true);
  const result = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(observed),
    apply,
    fixture.env,
  );
  expect(result.get(footerThread)).toMatchObject({
    cwd: alias,
    ctx: { na: true, why: "no native token count" },
    rate: prior.rate,
    name: prior.name,
  });
  await fixture.rollout(footerThread, {
    cwd: join(fixture.root, "nonexistent"),
  });
  const priorSeed = FleetSessionSchema.safeParse(prior);
  expect(priorSeed.success).toBe(true);
  if (!priorSeed.success) return;
  expect(
    await readCodexNativeSession(priorSeed.data, fixture.env),
  ).toMatchObject({ na: true });
  expect(
    (
      await bindNativeCodexFooters(
        agents,
        () => Promise.resolve(footer()),
        apply,
        { ...fixture.env, HOME: undefined },
      )
    ).size,
  ).toBe(0);
});

test("native source authority binds selected agent_session and clears that same authority", async () => {
  await using fixture = await nativeFixture();
  await fixture.rollout(footerThread);
  const selected = new Map<string, string>();
  const metadata = new Map<string, string>();
  const apply = (args: string[]) => {
    if (
      args[1] === "report-agent-session" &&
      args[args.indexOf("--source") + 1] === "herdr:codex"
    ) {
      const flag = args.indexOf("--agent-session-id");
      if (flag < 0) selected.delete(args[2] ?? "");
      else selected.set(args[2] ?? "", args[flag + 1] ?? "");
    }
    expect(
      args[1] === "report-metadata"
        ? args[args.indexOf("--source") + 1]
        : "dotfiles:herdr-projector",
    ).toBe("dotfiles:herdr-projector");
    if (args[1] === "report-metadata") {
      // Only the chunk that carries fleet_session_id speaks for it; later chunks leave it alone.
      const token = args.find((value) => value.startsWith("fleet_session_id="));
      if (token !== undefined)
        metadata.set(args[2] ?? "", token.slice("fleet_session_id=".length));
    }
    return Promise.resolve(true);
  };
  const agents = makeAgents();
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(footer()),
    apply,
    fixture.env,
  );
  await projectAgents(agents, sessions, apply);
  expect(selected.get("pane")).toBe(footerThread);
  expect(metadata.get("pane")).toBe(footerThread);
  const cleared = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve("no footer"),
    apply,
    fixture.env,
  );
  await projectAgents(agents, cleared, apply);
  expect(selected.has("pane")).toBe(false);
  expect(metadata.get("pane")).toBe("");
});

test("same-ID creation cwd and verified native runtime cwd have distinct authorities", async () => {
  await using fixture = await nativeFixture();
  const creation = "/mnt/g/My Drive/fuyu  sktn/Personal-Drive";
  const runtime = "/mnt/g/my drive/fuyu  sktn/personal-drive";
  const id = "01a14aa8-a8bd-7520-a062-ad2fec436099";
  const path = await fixture.rollout(id, { cwd: creation });
  const prior = session({
    vendor: "codex",
    session_id: id,
    cwd: creation,
    pane_id: "pane",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);
  const observed = footer(id)
    .replace("~/project", runtime)
    .replace("Working", "Ready");
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const agents = makeAgents();
  const result = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(observed),
    apply,
    fixture.env,
  );
  expect(result.get(id)).toMatchObject({
    cwd: runtime,
    model: "GPT-6.1-Sol",
    effort: "medium",
    ctx: { na: true, why: "no native token count" },
    rate: prior.rate,
    name: prior.name,
  });
  const strictSeed = FleetSessionSchema.safeParse({ ...prior, cwd: runtime });
  expect(strictSeed.success).toBe(true);
  if (!strictSeed.success) return;
  expect(
    await readCodexNativeSession(strictSeed.data, fixture.env, path),
  ).toMatchObject({ na: true });
  for (const overrides of [
    { id: nextThread },
    { originator: "Claude Code" },
    { session_id: nextThread },
  ]) {
    await fixture.rollout(id, { cwd: creation, ...overrides });
    expect(
      (
        await bindNativeCodexFooters(
          agents,
          () => Promise.resolve(observed),
          apply,
          fixture.env,
        )
      ).size,
    ).toBe(0);
  }
});

test("complete native footer cannot bind a missing or over-limit exact rollout", async () => {
  await using fixture = await nativeFixture();
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  expect(
    (
      await bindNativeCodexFooters(
        makeAgents(),
        () => Promise.resolve(footer()),
        apply,
        fixture.env,
      )
    ).size,
  ).toBe(0);
  // Fixed session_meta limit stays 128 KiB; never scan history to recover a header.
  await fixture.rollout(footerThread, {
    base_instructions: { text: "x".repeat(128 * 1024) },
  });
  expect(
    (
      await bindNativeCodexFooters(
        makeAgents(),
        () => Promise.resolve(footer()),
        apply,
        fixture.env,
      )
    ).size,
  ).toBe(0);
  expect(calls.every((args) => !args.includes("--agent-session-id"))).toBe(
    true,
  );
  expect(await readFleetSession(footerThread, fixture.env)).toMatchObject({
    na: true,
  });
});

test("registered exact rollout supplies display metadata without refreshing fleet state", async () => {
  await using fixture = await nativeFixture();
  // This is a fresh list response whose source fields could have been written
  // by the projector on an earlier pass. The rollout and cwd match too, but
  // none of that proves this pane still displays the registered session.
  const parsed = AgentSchema.safeParse({
    agent: "codex",
    pane_id: "same-cwd-pane",
    tab_id: "same-cwd-tab",
    cwd: "/workspace/project",
    agent_session: {
      value: footerThread,
      source: "herdr:codex",
      kind: "id",
      agent: "codex",
    },
  });
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const agents = [parsed.data];
  await fixture.rollout(footerThread);
  const prior = session({
    vendor: "codex",
    session_id: footerThread,
    cwd: "/workspace/project",
    pane_id: "old-same-cwd-pane",
    model: "stale-model",
    effort: "ultra",
  });
  expect((await writeFleetSession(prior, fixture.env)).isOk()).toBe(true);
  const path = join(fixture.root, "fleet", "sessions", `${footerThread}.json`);
  const before = await stat(path, { bigint: true });
  const content = await readFile(path, "utf8");
  const calls: string[][] = [];
  const apply = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(true);
  };
  const sessions = await bindNativeCodexFooters(
    agents,
    () => Promise.resolve(undefined),
    apply,
    fixture.env,
  );
  expect(sessions.get(footerThread)).toMatchObject({
    model: "gpt-6-astra",
    effort: "high",
    session_id: footerThread,
  });
  expect(agents[0]?.agent_session?.value).toBe(footerThread);
  expect(calls).toStrictEqual([]);
  await projectAgents(agents, sessions, apply);
  const after = await stat(path, { bigint: true });
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeNs).toBe(before.mtimeNs);
  expect(await readFile(path, "utf8")).toBe(content);
  expect(mergeReports(calls)[0]).toStrictEqual([
    "tab",
    "rename",
    "same-cwd-tab",
    "codex · n/a(name unavailable)",
  ]);
  expect(mergeReports(calls)[1]).toContain(`fleet_session_id=${footerThread}`);
  expect(mergeReports(calls)[1]).toContain("model=gpt-6-astra");
  expect(mergeReports(calls)[1]).toContain("effort=high");
});

test("untrusted provenance receives no provisional display ID", async () => {
  await using fixture = await nativeFixture();
  const sourceRow = ownerList.agents[0];
  expect(sourceRow).toBeDefined();
  if (sourceRow === undefined) return;
  for (const override of [
    { source: "dotfiles:herdr-projector" },
    { agent: "claude" },
    { kind: "name" },
  ]) {
    const parsed = AgentSchema.safeParse({
      ...sourceRow,
      agent_session: { ...sourceRow.agent_session, ...override },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const agents = [parsed.data];
    const calls: string[][] = [];
    const sessions = await bindNativeCodexFooters(
      agents,
      () => Promise.resolve(undefined),
      (args) => {
        calls.push(args);
        return Promise.resolve(true);
      },
      fixture.env,
    );
    expect(sessions.size).toBe(0);
    expect(agents[0]?.agent_session).toBeUndefined();
    expect(mergeReports(calls).at(-1)).not.toContain("--agent-session-id");
  }
});

const tail = (mode: string) => `❯\n  Job: idle\n  ${mode}\n`;

test("row 3 sh is each agent pane's own footer count, never the plain panes of its tab", async () => {
  const panes = [
    { agent: "claude", pane_id: "w9:p1", tab_id: "w9:tE" },
    { agent: "claude", pane_id: "w9:p2", tab_id: "w9:tE" },
    { agent: "claude", pane_id: "w9:p3", tab_id: "w9:tE" },
    { agent: "codex", pane_id: "w9:p4", tab_id: "w9:tE" },
  ];
  // The tab also holds plain shell panes; they have no footer and so never enter any count.
  const footers = new Map([
    ["w9:p1", tail("⏵⏵ auto mode on · 1 shell · 1 feedback draft")],
    ["w9:p2", tail("⏵⏵ auto mode on")],
    ["w9:p3", "unreadable"],
  ]);
  const shellCounts = new Map<string, number>();
  for (const [pane, text] of footers) {
    const shells = claudeFooterShells(text);
    if (shells !== undefined) shellCounts.set(pane, shells);
  }
  const calls: string[][] = [];
  await projectAgents(
    panes,
    new Map(),
    (args) => {
      calls.push(args);
      return Promise.resolve(true);
    },
    new Map(),
    new Map(),
    new Map(),
    undefined,
    new Map(),
    new Map(),
    shellCounts,
  );
  const reports = calls.filter((args) => args[1] === "report-metadata");
  // No cpu reading: the ram token reads "cpu ?" and the count tokens follow it. A count of 1 or
  // more is the cyan `shells_on` token; 0 and `?` are the grey `shells_off`.
  expect(mergeReports(reports)[0]).toContain("ram=cpu ?");
  expect(mergeReports(reports)[0]).toContain("shells_on=1 sh");
  expect(mergeReports(reports)[0]).toContain("workers_off=? wkr");
  expect(mergeReports(reports)[1]).toContain("shells_off=0 sh");
  expect(mergeReports(reports)[2]).toContain("shells_off=? sh");
  expect(mergeReports(reports)[3]).toContain("shells_off=? sh");
});

test("widest agent pane splits its metadata into reports of at most 16 tokens", async () => {
  const pane = "w9:p1N";
  const agents = [{ agent: "claude", pane_id: pane, tab_id: "t1" }];
  // Identity 3 + agent_detail + the four ctx tokens + rc + rc_reason + fleet_session_id, the cpu
  // quartet, ram, the workers and shells pairs, and the 5 retired clears: 25 token entries in all,
  // one per name below.
  const expectedNames = [
    "fullname",
    "model",
    "effort",
    "agent_detail",
    "ctx_lo",
    "ctx_mid",
    "ctx_hi",
    "ctx_off",
    "rc",
    "rc_reason",
    "fleet_session_id",
    "cpu_idle",
    "cpu_lo",
    "cpu_mid",
    "cpu_hi",
    "ram",
    "workers_on",
    "workers_off",
    "shells_on",
    "shells_off",
    "alert_err",
    "alert_warn",
    "resources",
    "counts",
    "workers",
    "cpu",
    "vram",
  ];
  // projectAgents reports its updated count on stdout ("projected N pane(s)"); it returns 0.
  const run = (apply: (args: string[]) => Promise<boolean>) => {
    const original = process.stdout.write.bind(process.stdout);
    let out = "";
    process.stdout.write = (chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    };
    return projectAgents(
      agents,
      new Map(),
      apply,
      new Map(),
      new Map([[pane, "on"]]),
      new Map(),
      undefined,
      new Map(),
      new Map(),
      new Map([[pane, 1]]),
    )
      .finally(() => {
        process.stdout.write = original;
      })
      .then(() => Number(/projected (\d+) pane\(s\)/u.exec(out)?.[1] ?? -1));
  };
  const calls: string[][] = [];
  const updated = await run((args) => {
    calls.push(args);
    return Promise.resolve(true);
  });
  const reports = calls.filter((args) => args[1] === "report-metadata");
  for (const report of reports) {
    expect(report[2]).toBe(pane);
    expect(report[report.indexOf("--source") + 1]).toBe(
      "dotfiles:herdr-projector",
    );
    expect(tokenNamesOf(report).length).toBeLessThanOrEqual(16);
  }
  const names = reports.flatMap((report) => tokenNamesOf(report));
  expect(names.toSorted()).toStrictEqual(expectedNames.toSorted());
  expect(updated).toBe(1);

  // The pane counts as updated only when every call succeeded: a failing later call means 0.
  let reportCalls = 0;
  const failed = await run((args) =>
    Promise.resolve(args[1] !== "report-metadata" || ++reportCalls === 1),
  );
  expect(reportCalls).toBe(2);
  expect(failed).toBe(0);
});
