import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGpuSampler } from "#src/gpu-sampler.ts";
import { ownerState } from "#tests/gpu-owner-fixture.ts";

// The check refuses every other system: its process inventory is Linux's /proc.
const linuxTest = test.skipIf(process.platform !== "linux");

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "gpu-sampler-check-"));
  dirs.push(dir);
  const procRoot = join(dir, "proc");
  await mkdir(procRoot);
  const statePath = join(dir, "gpu-owner.json");
  const at = Temporal.Now.instant().epochMilliseconds;
  await Bun.write(statePath, `${JSON.stringify(ownerState(at))}\n`);
  return { dir, procRoot, statePath, at };
}

async function procTask(
  procRoot: string,
  pid: number,
  state: string,
  wchan = "0",
) {
  const path = join(procRoot, String(pid));
  await mkdir(path);
  await writeFile(
    join(path, "stat"),
    `${pid} (fixture process) ${state} 1 0 0\n`,
  );
  await writeFile(join(path, "wchan"), `${wchan}\n`);
}

function expectFailuresToContain(failures: string[], fragments: string[]) {
  for (const fragment of fragments)
    expect(failures.some((failure) => failure.includes(fragment))).toBe(true);
}

linuxTest(
  "passes when the proc inventory is clear and the latest GPU probe succeeded [needs Linux /proc]",
  async () => {
    const f = await fixture();
    expect(await checkGpuSampler(f)).toStrictEqual({ ok: true, failures: [] });
  },
);

linuxTest(
  "reports an admitted-job pause as OK without requiring a fresh probe [needs Linux /proc]",
  async () => {
    const f = await fixture();
    await Bun.write(
      f.statePath,
      `${JSON.stringify({
        schema: 1,
        attemptAt: f.at,
        sampledAt: f.at,
        lastProbeAt: f.at - 60_000,
        na: true,
        paused: true,
        holder: { slot: "gpu.0.0", pid: 2468 },
        devices: [],
        processes: [],
        samples: [],
      })}\n`,
    );
    expect(await checkGpuSampler(f)).toStrictEqual({
      ok: true,
      failures: [],
      paused: "probe paused: GPU job admitted (slot gpu.0.0, PID 2468)",
    });
  },
);

linuxTest(
  "reports dxg D-state, GPU-holding zombie, failed probe, and unresponsive state [needs Linux /proc]",
  async () => {
    const f = await fixture();
    await procTask(f.procRoot, 42, "Z");
    await procTask(f.procRoot, 99, "D", "dxgvmb_send_sync_msg");
    await Bun.write(
      f.statePath,
      `${JSON.stringify({
        ...ownerState(f.at - 10),
        attemptAt: f.at,
        unresponsiveSince: f.at - 5,
      })}\n`,
    );

    const result = await checkGpuSampler(f);
    expect(result.ok).toBe(false);
    expectFailuresToContain(result.failures, [
      "D-state process(es) in dxg: 99",
      "GPU-holding zombie process(es): 42",
      "last GPU probe did not succeed",
      "unresponsiveSince is set",
    ]);
  },
);

linuxTest(
  "reports the underlying slot inventory error instead of an admitted-job pause [needs Linux /proc]",
  async () => {
    const f = await fixture();
    const why =
      "probe paused: GPU slot state unavailable: lslocks exited 3: denied";
    await Bun.write(
      f.statePath,
      JSON.stringify({
        ...ownerState(f.at),
        paused: true,
        na: true,
        why,
      }),
    );
    expect(await checkGpuSampler(f)).toStrictEqual({
      ok: false,
      failures: [why],
    });
  },
);

test("fails closed when state or process inventory cannot be verified", async () => {
  const f = await fixture();
  await rm(f.statePath);
  const result = await checkGpuSampler({
    ...f,
    procRoot: join(f.dir, "missing-proc"),
  });
  expect(result.ok).toBe(false);
  expectFailuresToContain(result.failures, [
    "process inventory incomplete",
    "GPU sampler state unavailable or invalid",
    "cannot verify GPU-holding zombies",
    "last GPU probe did not succeed",
    "cannot verify unresponsiveSince",
  ]);
});

linuxTest(
  "fails closed for a D-state task whose wait channel cannot be identified [needs Linux /proc]",
  async () => {
    const f = await fixture();
    await procTask(f.procRoot, 100, "D", "0");
    const result = await checkGpuSampler(f);
    expect(result.ok).toBe(false);
    expectFailuresToContain(result.failures, [
      "cannot identify wait channel for D-state process 100",
    ]);
  },
);

test("legacy GPU state fields are ignored and the current reading omits them", async () => {
  const { readGpuState, gpuReadFromState } =
    await import("#src/gpu-samples.ts");
  const f = await fixture();
  const old = {
    ...ownerState(f.at),
    avg15Pct: 25,
    avg60Pct: 25,
    samples15: 3,
  };
  await Bun.write(f.statePath, JSON.stringify(old));
  const state = await readGpuState(f.statePath);
  expect(state).toBeDefined();
  expect(state).not.toHaveProperty("avg15Pct");
  expect(state).not.toHaveProperty("avg60Pct");
  expect(state).not.toHaveProperty("samples15");
  const reading = gpuReadFromState(state, f.at);
  const value = reading.unwrap();
  expect(value).toHaveProperty("nowPct");
  expect(value).not.toHaveProperty("avg15Pct");
  expect(value).not.toHaveProperty("avg60Pct");
  expect(value).not.toHaveProperty("samples15");
});
