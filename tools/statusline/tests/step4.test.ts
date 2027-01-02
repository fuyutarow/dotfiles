import { afterEach, expect, test, spyOn } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { readCoreRuns } from "#src/core-runs.ts";
import { render } from "#src/format.ts";
import { readHostLoadAsync } from "#src/host-load.ts";
import { sysRow } from "#src/host-display.ts";
import { fleetLine } from "#src/fleet-line.ts";
import { seedAgxSnapshot } from "#tests/helpers.ts";

const roots: string[] = [];
const oldXdg = process.env["XDG_STATE_HOME"];
const oldProc = process.env["STATUSLINE_PROC_ROOT"];
const oldPath = process.env["PATH"];
afterEach(async () => {
  if (oldXdg === undefined) delete process.env["XDG_STATE_HOME"];
  else process.env["XDG_STATE_HOME"] = oldXdg;
  if (oldProc === undefined) delete process.env["STATUSLINE_PROC_ROOT"];
  else process.env["STATUSLINE_PROC_ROOT"] = oldProc;
  if (oldPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = oldPath;
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "statusline-step4-"));
  roots.push(root);
  return root;
}
async function nvidiaPath(root: string): Promise<string> {
  const path = join(root, "nvidia-smi");
  await standIn(path, "#!/bin/sh\nexit 99\n");
  return root;
}
const at = () => Temporal.Now.instant().epochMilliseconds;
const worker = {
  id: "running",
  ticket: "working",
  state: "running",
  row: "terra-high",
  dispatcher_session: "here",
  phase: "working",
};
const ownerEnv = (root: string): NodeJS.ProcessEnv => ({
  HOME: root,
  STATUSLINE_OWNER_STATE: join(root, "statusline/owner.json"),
});
const baseSnapshot = () => ({
  output: JSON.stringify({
    runs: [worker],
    summary: {
      running: 1,
      unattributed: 0,
      sessions: { here: { here: 1, other: 0 } },
      noSession: { here: 0, other: 1 },
    },
  }),
  capturedAt: at(),
});
function seed(root: string, snapshot: Parameters<typeof seedAgxSnapshot>[1]) {
  seedAgxSnapshot(ownerEnv(root), snapshot, root);
}
function output(scan: Awaited<ReturnType<typeof readCoreRuns>>) {
  return Bun.stripANSI(
    render({
      cwd: "/fixture",
      sid: "here",
      model: "fixture",
      wfOn: false,
      rc: "off",
      rlModel: [],

      routes: Result.ok(scan),
      vram: undefined,
      disks: Result.ok([]),
      cpuPct: Result.ok(0),
      ram: Result.ok({ pct: 0, frac: "0/1G" }),
    }),
  );
}
test("only running workers: worker rows remain and the bottom row is absent", async () => {
  const root = await fixture();
  seed(root, baseSnapshot());
  const scan = await readCoreRuns(ownerEnv(root), "here", root);
  const text = output(scan);
  expect(text.split("\n").at(-1)).toContain("working │ working");
  expect(fleetLine(scan)).toBe("");
  for (const token of [
    "agx fresh",
    "dispatch warning:",
    "recover:",
    "workers 1 running",
    "ws 0 here",
    " all",
    "collectable",
    "unlanded",
    "lost",
    "stale(",
  ])
    expect(text).not.toContain(token);
});
test("completed session judgments, accepted unlanded runs and remedy findings share one action row", async () => {
  const root = await fixture();
  const land = join(root, "land");
  await mkdir(land);
  seed(root, {
    output: JSON.stringify({
      runs: [worker],
      summary: {
        running: 1,
        unattributed: 0,
        sessions: { here: { here: 1, other: 0 } },
        noSession: { here: 0, other: 1 },
      },
    }),
    capturedAt: at(),
    judgments: { bySession: { here: 1 }, repository: 1, land: 1 },
    workspaces: {
      total: 2,
      unlanded: 1,
      collectable: 1,
      legacy: 0,
      capturedAt: at(),
    },
    findings: {
      kinds: { "accepted-landed-present": 14, unjudged: 200, orphaned: 31 },
      lost: 31,
      capturedAt: at(),
    },
  });
  const spawned = spyOn(Bun, "spawn");
  await Promise.resolve()
    .then(async () => {
      const scan = await readCoreRuns(ownerEnv(root), "here", root);
      expect(scan.actions).toStrictEqual({ judge: 1, land: 1 });
      expect(output(scan).split("\n").at(-1)).toBe(
        "judge 1 (agx worker judge) · land 1 (mise run push there) · ⚠ agx ticket gc --apply 14",
      );
      expect(spawned).not.toHaveBeenCalled();
    })
    .finally(() => {
      spawned.mockRestore();
    });
});
test("source ages name their source only alongside an action; elapsed idle time is silent", async () => {
  const root = await fixture();
  seed(root, baseSnapshot());
  const scan = await readCoreRuns(ownerEnv(root), "here", root);
  expect(fleetLine(scan)).toBe("");
  expect(
    fleetLine({
      ...scan,
      snapshotAgeSecs: 70,
      fleet: { running: 3, here: 1, other: 2, unattributed: 0 },
    }),
  ).toContain("+2 workers outside session here · stale runs ");
  expect(
    fleetLine({
      ...scan,
      snapshotAgeSecs: 0,
      actions: { judge: 1, land: 0 },
      workspaces: {
        total: 1,
        unlanded: 0,
        collectable: 0,
        legacy: 0,
        capturedAt: at() - 70_000,
        stale: true,
      },
    }),
  ).toContain("stale ws 70s");
});
test("gpu-owner stall replaces the utilization average with a JST recovery warning", async () => {
  const root = await fixture();
  process.env["PATH"] = await nvidiaPath(root);
  process.env["XDG_STATE_HOME"] = root;
  process.env["STATUSLINE_PROC_ROOT"] = join(root, "proc");
  await mkdir(join(root, "proc/2461429"), { recursive: true });
  await writeFile(join(root, "proc/2461429/comm"), "julia\n");
  await writeFile(
    join(root, "gpu-owner.json"),
    JSON.stringify({
      schema: 1,
      attemptAt: at(),
      sampledAt: at(),
      unresponsiveSince: Temporal.Instant.from("2026-10-16T23:07:00Z")
        .epochMilliseconds,
      consecutiveProbeMisses: 10,
      devices: [],
      processes: [{ pid: 2461429, usedMiB: null }],
      samples: [0, 1, 2].map((n) => ({
        ts: at() - n * 60_000,
        nextTs: at() + (1 - n) * 60_000,
        utilPct: 1,
        memUsedGiB: 1,
        memTotalGiB: 12,
      })),
    }),
  );
  const host = await readHostLoadAsync();
  const text = Bun.stripANSI(sysRow({ ...host, disks: Result.ok([]) }));
  expect(text).toContain("⚠ GPU stalled since 08:07 JST · gpu-sampler --check");
  expect(text.split("⚠ GPU stalled")).toHaveLength(2);
  expect(text).not.toContain("GPU≈");
});

test("sampler publishes a GPU stall over a previously good utilization sample", async () => {
  const root = await fixture();
  const path = await nvidiaPath(root);
  const owner = join(root, "statusline/owner.json");
  await mkdir(join(root, "statusline"), { recursive: true });
  await writeFile(
    owner,
    JSON.stringify({
      schema: 1,
      fields: {
        vram: {
          at: at(),
          value: {
            value: { pct: 10, frac: "1/12G", gpuAvg15: 1, gpuSamples15: 15 },
          },
        },
      },
    }),
  );
  await writeFile(
    join(root, "gpu-owner.json"),
    JSON.stringify({
      schema: 1,
      attemptAt: at(),
      unresponsiveSince: at() - 60_000,
      devices: [],
      processes: [],
      samples: [],
    }),
  );
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "sample-fixture.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        XDG_STATE_HOME: root,
        XDG_CACHE_HOME: join(root, "cache"),
        STATUSLINE_OWNER_STATE: owner,
        STATUSLINE_CACHE_ROOT: join(root, "cache"),
        STATUSLINE_DISK_RATE_STATE: join(root, "disk-rate.json"),
        PATH: path,
      },
      stdin: new Blob([JSON.stringify({ cwd: root })]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, stdout + stderr).toBe(0);
  expect(await Bun.file(owner).text()).toContain("⚠ GPU stalled since ");
  expect(await Bun.file(owner).text()).toContain("JST · gpu-sampler --check");
  expect(await Bun.file(owner).text()).not.toContain('"gpuAvg15":1');
});

test("GPU owner fixtures cover first failed probe, recovery, and paused failures without driver calls", async () => {
  const root = await fixture();
  process.env["PATH"] = await nvidiaPath(root);
  process.env["XDG_STATE_HOME"] = root;
  const now = at();
  const state = {
    schema: 1,
    attemptAt: Temporal.Instant.from("2026-10-18T15:04:00Z").epochMilliseconds,
    sampledAt: now,
    devices: [],
    processes: [],
    samples: [0, 1, 2].map((n) => ({
      ts: now - (2 - n) * 60_000,
      nextTs: now - (1 - n) * 60_000,
      utilPct: 12,
      memUsedGiB: 1,
      memTotalGiB: 12,
    })),
  };
  for (const variant of [
    { consecutiveProbeMisses: 1 },
    { consecutiveProbeMisses: 0 },
    { consecutiveProbeMisses: 3, paused: true },
    { consecutiveProbeMisses: 3, paused: true, unresponsiveSince: 0 },
  ]) {
    await writeFile(
      join(root, "gpu-owner.json"),
      JSON.stringify({ ...state, ...variant }),
    );
    const before = await Bun.file(join(root, "gpu-owner.json")).text();
    const reading = (await readHostLoadAsync()).vram;
    const text = Bun.stripANSI(
      sysRow({
        cpuPct: Result.ok(1),
        ram: Result.ok({ frac: "1/2G", pct: 50 }),
        vram: reading,
        disks: Result.ok([]),
        tmp: [],
      }),
    );
    const stalled =
      variant.consecutiveProbeMisses > 0 && variant.paused !== true;
    // The text the calm (not stalled) branch requires; empty while stalled, which is checked below.
    const calm = stalled ? "" : text;
    expect(stalled ? text : "").toContain(
      stalled ? "⚠ GPU stalled since 00:04 JST · gpu-sampler --check" : "",
    );
    expect(stalled ? text : "").not.toContain(stalled ? "GPU≈" : "x");
    expect(calm).not.toContain("stalled");
    expect(calm).not.toContain("gpu-sampler --check");
    expect(calm).toContain(stalled ? "" : "GPU 12% · VRAM");
    expect(await Bun.file(join(root, "gpu-owner.json")).text()).toBe(before);
  }
});

test("owner judgment projection renders only the current session count", async () => {
  const root = await fixture();
  seed(root, {
    output: JSON.stringify({
      runs: [worker],
      summary: {
        running: 1,
        unattributed: 0,
        sessions: { here: { here: 1, other: 0 } },
        noSession: { here: 0, other: 1 },
      },
    }),
    capturedAt: at(),
    judgments: { bySession: { here: 2 }, repository: 2, land: 0 },
  });
  const scan = await readCoreRuns(ownerEnv(root), "here", root);
  expect(output(scan).split("\n").at(-1)).toBe("judge 2 (agx worker judge)");
});

test("owner workspace projection with no unlanded runs renders no land", async () => {
  const root = await fixture();
  seed(root, {
    output: JSON.stringify({
      runs: [worker],
      summary: {
        running: 1,
        unattributed: 0,
        sessions: { here: { here: 1, other: 0 } },
        noSession: { here: 0, other: 1 },
      },
    }),
    capturedAt: at(),
    judgments: { bySession: { here: 3 }, repository: 3, land: 0 },
    workspaces: {
      total: 3,
      unlanded: 0,
      collectable: 0,
      legacy: 0,
      capturedAt: at(),
      fleetKnown: true,
    },
  });
  const scan = await readCoreRuns(ownerEnv(root), "here", root);
  expect(scan.actions?.land).toBe(0);
  expect(output(scan)).not.toContain("(mise run push there)");
});

test("standalone scopes recent judgments to repository including published external workspaces", async () => {
  const root = await fixture();
  const keys = ["AGX_DISPATCHER_SESSION", "CLAUDE_CODE_SESSION_ID"];
  const saved = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];
  await Promise.resolve()
    .then(async () => {
      seed(root, {
        output: JSON.stringify({
          runs: [worker],
          summary: {
            running: 1,
            unattributed: 0,
            sessions: { here: { here: 1, other: 0 } },
            noSession: { here: 0, other: 1 },
          },
        }),
        capturedAt: at(),
        judgments: { bySession: {}, repository: 2, land: 1 },
        workspaces: {
          total: 1,
          unlanded: 1,
          collectable: 0,
          legacy: 0,
          capturedAt: at(),
        },
      });
      const scan = await readCoreRuns(
        ownerEnv(root),
        undefined,
        root + "/subdir",
      );
      expect(fleetLine(scan)).toStartWith("judge 2 (agx worker judge)");
      const unknown = await readCoreRuns(ownerEnv(root), undefined, "/unknown");
      expect(fleetLine(unknown)).toContain(
        "judge n/a (repository scope unavailable; agx worker doctor)",
      );
    })
    .finally(() => {
      keys.forEach((key, n) => {
        if (saved[n] === undefined) delete process.env[key];
        else process.env[key] = saved[n];
      });
    });
});
