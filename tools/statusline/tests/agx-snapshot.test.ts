import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  adaptAgxStatus,
  agxStatusKey,
  AgxStatusSchema,
  readAgxSnapshotAsync,
} from "#src/agx-snapshot.ts";
import { collectAgxRouting, collectAgxStatus } from "#src/agx-collector.ts";
import routing from "#tests/fixtures/agx-c5-1.5.0.json";
import { ownerStatePath } from "#src/owner-state.ts";
import { z } from "#src/zod.ts";
import { decoded, decodedJson } from "#tests/decode.ts";

const root = await mkdtemp(join(tmpdir(), "statusline-status-cli-"));
afterAll(() => rm(root, { recursive: true, force: true }));
// Five seconds more than the age that is asked for below: chrony may set the clock back while the tests run.
const at = Temporal.Now.instant().epochMilliseconds - 80_000;
const status = {
  schema: 1,
  runs: {
    source: "stale",
    captured_at: at,
    age_s: 75,
    reason: null,
    rows: [
      {
        id: "live",
        ticket: "work",
        row: "luna-high",
        state: "running",
        dispatcher_session: "session",
      },
    ],
    summary: {
      running: 3,
      late: 4,
      unattributed: 1,
      sessions: { session: { here: 1, other: 2 } },
      noSession: { here: 0, other: 3 },
    },
  },
  workspaces: {
    total: 7,
    unlanded: 2,
    collectable: 3,
    legacy: 1,
    here: 2,
    fleet_known: true,
    captured_at: at,
    stale: false,
  },
  findings: {
    schema: 1,
    findings: [],
    total: 6,
    complete: true,
    kinds: { orphaned: 2, unjudged: 4 },
    lost: 2,
    captured_at: at,
    stale: true,
  },
  judgments: { by_session: { session: 4 }, repository: 5, land: 2, why: null },
};
async function fixture(name: string) {
  const home = join(root, name);
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const env = {
    HOME: home,
    PATH: bin,
    STATUSLINE_OWNER_STATE: join(home, "owner.json"),
    STATUSLINE_CACHE_ROOT: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    AGX_STATUS_FILE: join(home, "status.json"),
    AGX_ROUTING_FILE: join(home, "routing.json"),
    AGX_CALLS: join(home, "calls.jsonl"),
  };
  await writeFile(env.AGX_STATUS_FILE, JSON.stringify(status));
  await writeFile(env.AGX_ROUTING_FILE, JSON.stringify(routing));
  await writeFile(
    join(home, "agx"),
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AGX_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(await Bun.file(process.argv[2] === "worker" ? process.env.AGX_ROUTING_FILE : process.env.AGX_STATUS_FILE).text());
process.exit(Number(process.env.AGX_STATUS_EXIT ?? 0));
`,
  );
  await chmod(join(home, "agx"), 0o755);
  await writeFile(
    join(bin, "mise"),
    `#!${process.execPath}
const args = process.argv.slice(2);
const prefix = ${JSON.stringify(["-C", REPO_ROOT, "exec", "--", "agx"])};
if (prefix.some((value, index) => args[index] !== value)) process.exit(91);
const command = args.slice(5);
if (!(command.length === 4 && command[0] === "status" && command[1] === "--json" && command[2] === "--cwd") && JSON.stringify(command) !== JSON.stringify(["worker", "stats", "--routing", "--window", "24h"])) process.exit(91);
const child = Bun.spawn([${JSON.stringify(join(home, "agx"))}, ...args.slice(5)], {
  env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`,
  );
  await chmod(join(bin, "mise"), 0o755);
  return env;
}
async function cache(
  env: NodeJS.ProcessEnv,
  cwd: string,
  value: unknown,
  error?: string,
) {
  await writeFile(
    ownerStatePath(env),
    JSON.stringify({
      schema: 1,
      fields: {
        [agxStatusKey(cwd)]: {
          at,
          value,
          ...(error === undefined ? {} : { error }),
        },
      },
    }),
  );
}

test("missing owner cache stays unknown without invoking agx or creating files", async () => {
  const env = await fixture("missing");
  expect(await readAgxSnapshotAsync(env)).toMatchObject({
    rows: undefined,
    reason: "snapshot unavailable",
  });
  expect(await Bun.file(env.AGX_CALLS).exists()).toBe(false);
  expect(await Bun.file(ownerStatePath(env)).exists()).toBe(false);
});

test("collector invokes the dotfiles mise pin without agx on PATH and adapts all supplied counts", async () => {
  const env = await fixture("adapter");
  const cwd = join(root, "repository with spaces");
  expect(Bun.which("agx", { PATH: env.PATH })).toBeNull();
  const result = await collectAgxStatus(cwd, env);
  expect(result.isOk()).toBe(true);
  if (result.isErr()) return;
  const wire = result.value;
  expect(await readFile(env.AGX_CALLS, "utf8")).toBe(
    JSON.stringify(["status", "--json", "--cwd", cwd]) + "\n",
  );
  expect(adaptAgxStatus(wire)).toStrictEqual({
    rows: status.runs.rows,
    summary: status.runs.summary,
    late: 4,
    runSource: { kind: "stale", capturedAt: at },
    ageSeconds: 75,
    reason: undefined,
    workspaces: {
      total: 7,
      unlanded: 2,
      collectable: 3,
      legacy: 1,
      here: 2,
      fleetKnown: true,
      capturedAt: at,
      stale: false,
    },
    findings: {
      kinds: status.findings.kinds,
      lost: 2,
      capturedAt: at,
      stale: true,
    },
    judgments: { session: 4 },
    repositoryJudgments: 5,
    land: 2,
    judgeWhy: undefined,
  });
  await cache(env, cwd, wire);
  expect((await readAgxSnapshotAsync(env, cwd)).rows).toStrictEqual(
    status.runs.rows,
  );
  expect((await readAgxSnapshotAsync(env, cwd)).summary).toStrictEqual(
    status.runs.summary,
  );
  expect((await readAgxSnapshotAsync(env, cwd)).late).toBe(4);
  expect(
    (await readFile(env.AGX_CALLS, "utf8")).trim().split("\n"),
  ).toHaveLength(1);
});

test("schema-1 unknown and null optional facts remain unavailable", () => {
  const wire = decoded(AgxStatusSchema, {
    ...status,
    runs: {
      source: "unknown",
      captured_at: null,
      age_s: null,
      reason: "snapshot unavailable",
      rows: null,
      summary: null,
    },
    workspaces: null,
    findings: null,
    judgments: {
      by_session: {},
      repository: 0,
      land: 0,
      why: "repository scope unavailable",
    },
  });
  expect(adaptAgxStatus(wire)).toMatchObject({
    rows: undefined,
    workspaces: undefined,
    findings: undefined,
    runSource: { kind: "unknown", why: "snapshot unavailable" },
    judgeWhy: "repository scope unavailable",
  });
});

const failure = (result: Awaited<ReturnType<typeof collectAgxStatus>>) =>
  result.match({
    ok: () => null,
    err: (error) => error.message,
  });

test("failed commands, malformed JSON, and unsupported schemas never become observations", async () => {
  const env = await fixture("invalid");
  expect(
    failure(await collectAgxStatus(root, { ...env, AGX_STATUS_EXIT: "7" })),
  ).toContain("exit 7");
  for (const text of [
    "broken",
    JSON.stringify({ ...status, schema: 2 }),
    JSON.stringify({ ...status, judgments: { ...status.judgments, land: -1 } }),
  ]) {
    await writeFile(env.AGX_STATUS_FILE, text);
    expect(failure(await collectAgxStatus(root, env))).toContain(
      "invalid schema-1 JSON",
    );
  }
  expect(failure(await collectAgxStatus(root, { ...env, PATH: "" }))).toContain(
    "no mise on PATH",
  );
});

test("cache replacement, scoped counts, and failed collection retain the owner's facts", async () => {
  const env = await fixture("cache");
  const cwd = join(root, "repo");
  const wire = {
    ...status,
    runs: { ...status.runs, source: "current", age_s: 0 },
  };
  await cache(env, cwd, wire);
  expect((await readAgxSnapshotAsync(env, join(cwd, "src"))).ageSeconds).toBe(
    0,
  );
  const outside = await readAgxSnapshotAsync(env, join(root, "other"));
  expect(outside.workspaces?.here).toBeUndefined();
  expect(outside.repositoryJudgments).toBeUndefined();
  expect(outside.judgments).toStrictEqual({ session: 4 });
  expect(outside.land).toBeUndefined();
  await cache(env, cwd, wire, "agx status exit 7");
  const stale = await readAgxSnapshotAsync(env, cwd);
  expect(stale.rows).toStrictEqual(status.runs.rows);
  expect(stale.runSource.kind).toBe("stale");
  expect(stale.ageSeconds).toBeGreaterThanOrEqual(75);
  expect(stale.findings?.stale).toBe(true);
  expect(stale.workspaces?.stale).toBe(true);
  await cache(env, cwd, { ...wire, runs: { ...wire.runs, rows: [] } });
  expect((await readAgxSnapshotAsync(env, cwd)).rows).toStrictEqual([]);
  await writeFile(
    ownerStatePath(env) + ".last-good",
    await readFile(ownerStatePath(env)),
  );
  await writeFile(ownerStatePath(env), "partial");
  expect((await readAgxSnapshotAsync(env, cwd)).rows).toStrictEqual([]);
  expect((await readAgxSnapshotAsync(env, cwd)).runSource.kind).toBe("stale");
});

test("sampler publishes CLI state once per directory and retains failed collections", async () => {
  const env = await fixture("sampler");
  const sample = async (extra: NodeJS.ProcessEnv = {}) => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "sample-fixture.ts")],
      {
        cwd: env.HOME,
        env: { ...env, ...extra },
        stdin: new Blob([JSON.stringify({ cwd: env.HOME })]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      },
    );
    const [out, err, exit] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(exit, out + err).toBe(0);
  };
  await sample();
  const calls = (await readFile(env.AGX_CALLS, "utf8")).trim().split("\n");
  expect(new Set(calls).size, calls.join("\n")).toBe(calls.length);
  expect(calls).toContain(
    JSON.stringify(["status", "--json", "--cwd", env.HOME]),
  );
  expect(
    calls.filter(
      (line) =>
        line ===
        JSON.stringify(["worker", "stats", "--routing", "--window", "24h"]),
    ),
  ).toHaveLength(1);
  expect((await readAgxSnapshotAsync(env, env.HOME)).repositoryJudgments).toBe(
    5,
  );
  // A run inside the interval keeps the stored status instead of asking again.
  await sample();
  const statusCalls = (await readFile(env.AGX_CALLS, "utf8"))
    .split("\n")
    .filter((line) => line.startsWith('["status"'));
  expect(statusCalls).toHaveLength(
    calls.filter((line) => line.startsWith('["status"')).length,
  );
  // Age the stored values past every collection interval, so the next run asks again.
  const stored = await readFile(ownerStatePath(env), "utf8");
  await writeFile(
    ownerStatePath(env),
    stored.replaceAll(/"at":\d+/gu, '"at":0'),
  );
  await sample({ AGX_STATUS_EXIT: "7" });
  const retained = await readAgxSnapshotAsync(env, env.HOME);
  expect(retained.rows).toStrictEqual(status.runs.rows);
  expect(retained.runSource.kind).toBe("stale");
  expect(retained.reason).toContain("exit 7");
}, 30_000);

test("render route reader uses cache with process, network and writes forbidden", async () => {
  const env = await fixture("render");
  await cache(env, env.HOME, status);
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(import.meta.dir, "no-process-preload.ts"),
      "--eval",
      `import { readCoreRuns } from ${JSON.stringify(join(REPO_ROOT, "tools/statusline/src/core-runs.ts"))};
process.stdout.write(JSON.stringify(await readCoreRuns(process.env, "session", process.env.HOME)));`,
    ],
    {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    },
  );
  const [out, err, exit] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expect(exit, err).toBe(0);
  const scan = decodedJson(
    z.object({
      actions: z.object({ judge: z.number(), land: z.number() }),
      fleet: z.object({ here: z.number(), other: z.number() }),
    }),
    out,
  );
  expect(scan.actions).toStrictEqual({ judge: 4, land: 2 });
  expect(scan.fleet).toStrictEqual({ here: 1, other: 2 });
  expect(await Bun.file(env.AGX_CALLS).exists()).toBe(false);
});

test("C1 additive findings and incomplete observations retain owner facts", async () => {
  const env = await fixture("doctor-contract");
  const wire = {
    ...status,
    future: "additive",
    findings: {
      ...status.findings,
      complete: false,
      stale: false,
      kinds: { "future.kind / arbitrary": 3 },
      lost: 0,
      members: "not consumed",
    },
  };
  await writeFile(env.AGX_STATUS_FILE, JSON.stringify(wire));
  const result = await collectAgxStatus(env.HOME, env);
  const snapshot = result.match({
    ok: (value) => adaptAgxStatus(value),
    err: (error) => expect.unreachable(error),
  });
  expect(snapshot.findings).toMatchObject({
    kinds: { "future.kind / arbitrary": 3 },
    lost: 0,
    stale: true,
  });
  await writeFile(
    env.AGX_STATUS_FILE,
    JSON.stringify({ ...wire, findings: { ...wire.findings, schema: 2 } }),
  );
  expect(failure(await collectAgxStatus(env.HOME, env))).toContain(
    "invalid schema-1 JSON",
  );
  await cache(env, env.HOME, { ...wire, schema: 2 });
  expect((await readAgxSnapshotAsync(env, env.HOME)).runSource).toStrictEqual({
    kind: "unknown",
    why: "invalid schema-1 agx status",
  });
});

test("C5 collector uses the pinned routing command and rejects unavailable observations", async () => {
  const env = await fixture("routing-contract");
  const collected = await collectAgxRouting(env);
  expect(collected.isOk()).toBe(true);
  expect(
    collected.match({
      ok: (value) => value.jev,
      err: () => null,
    }),
  ).toStrictEqual({
    denominator: routing.jev.denominator,
    codex_pick_count: routing.jev.codex_pick_count,
    codex_share: routing.jev.codex_share,
  });
  expect(await readFile(env.AGX_CALLS, "utf8")).toBe(
    JSON.stringify(["worker", "stats", "--routing", "--window", "24h"]) + "\n",
  );
  const failed = async (extra: NodeJS.ProcessEnv = {}) =>
    (await collectAgxRouting({ ...env, ...extra })).match({
      ok: () => null,
      err: (error) => error.message,
    });
  expect(await failed({ AGX_STATUS_EXIT: "7" })).toContain("exit 7");
  expect(await failed({ PATH: "" })).toContain("no mise on PATH");
  for (const text of [
    "broken",
    JSON.stringify({ ...routing, schema: 2 }),
    JSON.stringify({ ...routing, jev: { ...routing.jev, denominator: null } }),
  ]) {
    await writeFile(env.AGX_ROUTING_FILE, text);
    expect(await failed()).toContain("invalid schema-1 JSON");
  }
});

test.each([false, true])(
  "warning cache renders without processes, network or writes (failed collection: %s)",
  async (failed) => {
    const env = await fixture(`warning-render-${failed}`);
    await writeFile(
      ownerStatePath(env),
      JSON.stringify({
        schema: 1,
        fields: {
          dispatchWarning: {
            at,
            value: { value: "codex 0/5 picks ⚠" },
            ...(failed ? { error: "agx routing stats unavailable" } : {}),
          },
        },
      }),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "no-process-preload.ts"),
        "--eval",
        `import { buildDataframe } from ${JSON.stringify(join(REPO_ROOT, "tools/statusline/src/build-dataframe.ts"))};
const frame = await buildDataframe({ cwd: process.env.HOME });
process.stdout.write(frame.dispatchWarning ?? "absent");`,
      ],
      { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000 },
    );
    const [out, err, exit] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(exit, err).toBe(0);
    expect(out).toBe(failed ? "absent" : "codex 0/5 picks ⚠");
    expect(await Bun.file(env.AGX_CALLS).exists()).toBe(false);
  },
);
