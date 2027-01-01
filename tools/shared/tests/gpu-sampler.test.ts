import { REPO_ROOT } from "#src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  readdir,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDxgEpisodes } from "#src/gpu-dxg-episodes.ts";
import { jsonOf, z } from "#src/zod.ts";
import { gpuReadFromState, readGpuState } from "#src/gpu-samples.ts";
import {
  checkGpuSampler,
  hostHasNvidiaSmi,
  parseGpuXml,
  runGpuSampler,
  gpuSlotHeld,
} from "#src/gpu-sampler.ts";
import { GPU_XML, ownerState } from "#tests/gpu-owner-fixture.ts";

// The sampler refuses every other system: it proves drivers and slots from Linux's /proc.
const linuxTest = test.skipIf(process.platform !== "linux");

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});
async function fixture(hang = false) {
  const dir = await mkdtemp(join(tmpdir(), "gpu-owner-"));
  dirs.push(dir);
  const calls = join(dir, "calls");
  const procRoot = join(dir, "proc");
  await mkdir(procRoot);
  const slotDirectory = join(dir, "slots");
  await mkdir(slotDirectory);
  const lslocksPath = join(dir, "lslocks");
  await writeFile(
    lslocksPath,
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ locks: [] }))});\n`,
    { mode: 0o755 },
  );
  const binary = join(dir, "nvidia-smi");
  // A real executable with a bounded native timeout; never falls back to the host binary.
  await writeFile(
    binary,
    `#!${process.execPath}\nimport { appendFile } from "node:fs/promises"; await appendFile(${JSON.stringify(calls)}, "x");\n${hang ? "await Bun.sleep(30000);" : `process.stdout.write(${JSON.stringify(GPU_XML)});`}\n`,
    { mode: 0o755 },
  );
  return {
    dir,
    calls,
    binary,
    slotDirectory,
    options: {
      statePath: join(dir, "state.json"),
      path: dir,
      fallbacks: [],
      procRoot,
      slotDirectory,
      lslocksPath,
      timeoutMs: hang ? 250 : 5000,
    },
  };
}

async function procThread(
  procRoot: string,
  tgid: number,
  tid: number,
  starttime: number,
  state = "D",
  wchan = "dxgvmb_send_sync_msg",
) {
  const leader = join(procRoot, String(tgid));
  const task = join(leader, "task", String(tid));
  await mkdir(task, { recursive: true });
  const fields = [
    state,
    ...Array.from({ length: 18 }, () => "0"),
    String(starttime),
  ];
  await writeFile(
    join(task, "stat"),
    `${tid} (fixture worker) ${fields.join(" ")}\n`,
  );
  await writeFile(join(task, "wchan"), `${wchan}\n`);
  await writeFile(
    join(task, "cgroup"),
    "0::/user.slice/user@1000.service/app.slice/session-c11.scope\n",
  );
}
const DxgTestLineSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("episode"),
    episodeId: z.string(),
    firstSeen: z.number(),
    lastSeen: z.number(),
    durationMs: z.number(),
    tgid: z.number(),
    tid: z.number(),
    starttime: z.string(),
    comm: z.string(),
    unit: z.string().nullable(),
    probeSucceeded: z.boolean(),
    closed: z.boolean(),
  }),
  z.object({
    kind: z.literal("scan"),
    complete: z.boolean(),
    probeSucceeded: z.boolean(),
  }),
]);
async function dxgLog(path: string) {
  return (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .flatMap((line) => {
      const parsed = jsonOf(DxgTestLineSchema).safeParse(line);
      return parsed.success ? [parsed.data] : [];
    });
}

linuxTest(
  "slot reader uses explicit unit environment and handles empty and unlocked slot directories [needs Linux /proc]",
  async () => {
    const { dir, options, calls } = await fixture();
    const runtime = join(dir, "runtime");
    const slots = join(runtime, "agent-resource", "slots");
    await mkdir(slots, { recursive: true });
    const module = join(REPO_ROOT, "tools/shared/src/gpu-sampler.ts");
    const childOptions = {
      ...options,
      slotDirectory: undefined,
      lslocksPath: undefined,
    };
    const script = `import { gpuSlotHeld, runGpuSampler } from ${JSON.stringify(module)};
      const options = ${JSON.stringify(childOptions)};
      if (await gpuSlotHeld(options) !== false) throw new Error("expected no slot holder");
      process.stdout.write(await runGpuSampler(options));`;
    for (const populated of [false, true]) {
      if (populated) await writeFile(join(slots, "gpu.0.0"), "");
      const child = Bun.spawn([process.execPath, "-e", script], {
        // No inherited shell variables: systemd supplies the runtime root and unit PATH.
        env: { HOME: dir, XDG_RUNTIME_DIR: runtime, PATH: "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      const [stdout, stderr, exit] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      expect(exit, stderr).toBe(0);
      expect(stdout).toBe(populated ? "refused: 60s interval" : "sampled");
    }
    expect(await Bun.file(calls).text()).toBe("x");
  },
);

test("a sample stays readable when the clock is set back by seconds, not when it lies far ahead", () => {
  const at = Temporal.Now.instant().epochMilliseconds;
  for (const [back, readable] of [
    [2_500, true],
    [5_000, true],
    [5_001, false],
  ] as const)
    expect(gpuReadFromState(ownerState(at), at - back).isOk()).toBe(readable);
});
linuxTest(
  "unreadable slot inventory writes a fresh reasoned pause and resumes immediately [needs Linux /proc]",
  async () => {
    const { options, calls, dir } = await fixture();
    const at = 1_000_000;
    expect(await runGpuSampler({ ...options, now: () => at })).toBe("sampled");
    const previous = await readGpuState(options.statePath);
    const invalid = join(dir, "not-a-directory");
    await writeFile(invalid, "");
    const result = await runGpuSampler({
      ...options,
      slotDirectory: invalid,
      now: () => at + 1,
    });
    expect(result).toContain("ENOTDIR");
    expect(await readGpuState(options.statePath)).toMatchObject({
      attemptAt: at + 1,
      sampledAt: at + 1,
      lastProbeAt: at,
      paused: true,
      na: true,
      why: result,
      samples: previous?.samples,
    });
    expect(await Bun.file(calls).text()).toBe("x");
    expect(await runGpuSampler({ ...options, now: () => at + 2 })).toBe(
      "sampled",
    );
  },
);

linuxTest(
  "slot reader reports command and parse failures with their underlying errors [needs Linux /proc]",
  async () => {
    const { options, slotDirectory } = await fixture();
    await writeFile(join(slotDirectory, "gpu.0.0"), "");
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stderr.write("inventory denied"); process.exit(3);\n`,
    );
    expect(await gpuSlotHeld(options)).toStrictEqual({
      error: `${options.lslocksPath} exited 3: inventory denied`,
    });
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write('invalid');\n`,
    );
    expect(JSON.stringify(await gpuSlotHeld(options))).toContain("invalid");
    expect(
      JSON.stringify(
        await gpuSlotHeld({ ...options, lslocksPath: "/nonexistent/lslocks" }),
      ),
    ).toContain("cannot start");
  },
);

linuxTest(
  "pauses during a held GPU slot without probing or counting a miss, then resumes immediately [needs Linux /proc]",
  async () => {
    const { options, calls, slotDirectory } = await fixture();
    const at = 1_000_000;
    expect(await runGpuSampler({ ...options, now: () => at })).toBe("sampled");
    const good = await readGpuState(options.statePath);
    expect(good?.sampledAt).toBe(at);

    const slot = join(slotDirectory, "gpu.0.0");
    await writeFile(slot, "");
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ locks: [{ path: slot, pid: 2468 }] }))});\n`,
      { mode: 0o755 },
    );
    await Bun.write(
      options.statePath,
      `${JSON.stringify({
        ...good,
        unresponsiveSince: at - 1,
        stallEvidence: "prior probe stall",
      })}\n`,
    );
    expect(await runGpuSampler({ ...options, now: () => at + 60_000 })).toBe(
      "probe paused: GPU job admitted",
    );
    const paused = await readGpuState(options.statePath);
    expect(paused).toMatchObject({
      na: true,
      paused: true,
      holder: { slot: "gpu.0.0", pid: 2468 },
      lastProbeAt: at,
      sampledAt: at + 60_000,
      attemptAt: at + 60_000,
      consecutiveProbeMisses: 0,
      samples: good?.samples,
    });
    const pausedRead = gpuReadFromState(paused, at + 60_000);
    expect(pausedRead.isErr() && pausedRead.error.message).toContain(
      "GPU stall recorded since",
    );
    expect(paused?.unresponsiveSince).toBe(at - 1);
    expect(paused?.stallEvidence).toBe("prior probe stall");
    expect(await Bun.file(calls).text()).toBe("x");

    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ locks: [] }))});\n`,
      { mode: 0o755 },
    );
    expect(await runGpuSampler({ ...options, now: () => at + 60_001 })).toBe(
      "sampled",
    );
    expect(await Bun.file(calls).text()).toBe("xx");
    expect((await readGpuState(options.statePath))?.sampledAt).toBe(
      at + 60_001,
    );
    expect((await readGpuState(options.statePath))?.lastProbeAt).toBe(
      at + 60_001,
    );
  },
);
linuxTest(
  "a held slot cannot mask an existing dxg D-state process and recovery clears it only after a successful probe [needs Linux /proc]",
  async () => {
    const { options, calls, slotDirectory } = await fixture();
    const at = 1_000_000;
    expect(await runGpuSampler({ ...options, now: () => at })).toBe("sampled");

    const slot = join(slotDirectory, "gpu.0.0");
    await writeFile(slot, "");
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ locks: [{ path: slot, pid: 2468 }] }))});\n`,
      { mode: 0o755 },
    );
    const pid = join(options.procRoot, "344072");
    await mkdir(pid);
    await writeFile(join(pid, "comm"), "nvidia-smi\n");
    await writeFile(join(pid, "cmdline"), "nvidia-smi\0-q\0-x\0");
    await writeFile(join(pid, "stat"), "344072 (nvidia-smi) D 1 0 0\n");
    await writeFile(join(pid, "wchan"), "dxgvmb_send_sync_msg\n");

    expect(await runGpuSampler({ ...options, now: () => at + 60_000 })).toBe(
      "slow sample: nvidia-smi exists",
    );
    expect(await Bun.file(calls).text()).toBe("x");
    const first = await readGpuState(options.statePath);
    expect(first).toMatchObject({
      consecutiveProbeMisses: 1,
    });
    expect(first?.paused).toBeUndefined();
    const firstCheck = await checkGpuSampler({
      statePath: options.statePath,
      procRoot: options.procRoot,
    });
    expect(firstCheck.ok).toBe(false);
    expect(firstCheck.failures.join("\n")).toContain(
      "D-state process(es) in dxg: 344072",
    );

    expect(await runGpuSampler({ ...options, now: () => at + 120_000 })).toBe(
      "unresponsive: nvidia-smi persists",
    );
    const stalled = await readGpuState(options.statePath);
    expect(stalled?.unresponsiveSince).toBe(at + 120_000);
    expect(stalled?.stallEvidence).toContain("nvidia-smi still running");
    expect(await Bun.file(calls).text()).toBe("x");

    await rm(pid, { recursive: true, force: true });
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ locks: [] }))});\n`,
      { mode: 0o755 },
    );
    expect(await runGpuSampler({ ...options, now: () => at + 180_000 })).toBe(
      "sampled",
    );
    const recovered = await readGpuState(options.statePath);
    expect(recovered?.unresponsiveSince).toBeUndefined();
    expect(recovered?.consecutiveProbeMisses).toBe(0);
    expect(await Bun.file(calls).text()).toBe("xx");
  },
);
test("one XML snapshot includes GPU memory, power, utilization and per-process memory", () => {
  expect(parseGpuXml(GPU_XML)).toStrictEqual({
    devices: ownerState(0).devices,
    processes: ownerState(0).processes,
  });
  expect(parseGpuXml(GPU_XML.replace("3584 MiB", "invalid"))).toBeUndefined();
  expect(parseGpuXml("garbage")).toBeUndefined();
  expect(
    parseGpuXml(GPU_XML.replace("512 MiB", "N/A"))?.processes[0]?.usedMiB,
  ).toBeNull();
});
linuxTest(
  "success and failure both persist the sixty-second cooldown across sampler restarts [needs Linux /proc]",
  async () => {
    const { calls, options, dir } = await fixture();
    let now = 1_000_000;
    expect(await runGpuSampler({ ...options, now: () => now })).toBe("sampled");
    now += 59_999;
    expect(await runGpuSampler({ ...options, now: () => now })).toContain(
      "60s",
    );
    now += 1;
    expect(await runGpuSampler({ ...options, now: () => now })).toBe("sampled");
    expect(await readFile(calls, "utf8")).toBe("xx");
    expect((await readGpuState(options.statePath))?.samples).toHaveLength(2);
    expect(
      (await readdir(dir)).some(
        (p) => p.endsWith(".tmp") || p.endsWith(".lock"),
      ),
    ).toBe(false);
    const failed = await fixture(true);
    now = 2_000_000;
    expect(await runGpuSampler({ ...failed.options, now: () => now })).toBe(
      "slow sample",
    );
    expect(
      (await dxgLog(join(failed.dir, "gpu-dxg-episodes.jsonl"))).some(
        (line) => line.kind === "scan" && !line.probeSucceeded,
      ),
    ).toBe(true);
    expect(
      (await readGpuState(failed.options.statePath))?.unresponsiveSince,
    ).toBeUndefined();
    expect(
      await runGpuSampler({ ...failed.options, now: () => now + 59_999 }),
    ).toContain("60s");
    expect(await readFile(failed.calls, "utf8")).toBe("x");
    now += 60_000;
    expect(await runGpuSampler({ ...failed.options, now: () => now })).toBe(
      "unresponsive",
    );
    expect(
      (await readGpuState(failed.options.statePath))?.stallEvidence,
    ).toContain("2 consecutive probe deadlines missed");
    await writeFile(
      failed.binary,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(GPU_XML)});\n`,
      { mode: 0o755 },
    );
    now += 60_000;
    expect(await runGpuSampler({ ...failed.options, now: () => now })).toBe(
      "sampled",
    );
    const recovered = await readGpuState(failed.options.statePath);
    expect(recovered?.unresponsiveSince).toBeUndefined();
    expect(recovered?.consecutiveProbeMisses).toBe(0);
  },
);
linuxTest(
  "concurrent owner requests and many consumers never multiply a hanging driver process [needs Linux /proc]",
  async () => {
    const { options, calls } = await fixture(true);
    const module = join(REPO_ROOT, "tools/shared/src/gpu-sampler.ts");
    const script = `import { runGpuSampler } from ${JSON.stringify(module)}; process.stdout.write(await runGpuSampler(${JSON.stringify({ ...options, timeoutMs: 1500 })}));`;
    const owners = Array.from({ length: 10 }, async () => {
      const child = Bun.spawn([process.execPath, "-e", script], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 8000,
      });
      const [out, stderr, exit] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(exit).toBe(0);
      return out;
    });
    const deadline = performance.now() + 5000;
    while (!(await Bun.file(calls).exists()) && performance.now() < deadline)
      await Bun.sleep(10);
    const readers = await Promise.all(
      Array.from({ length: 40 }, () =>
        readGpuState(options.statePath).then((state) =>
          gpuReadFromState(state),
        ),
      ),
    );
    expect(readers.every((r) => r.isErr())).toBe(true);
    expect(
      (await Promise.all(owners)).filter((out) => out === "slow sample"),
    ).toHaveLength(1);
    expect(
      (await readGpuState(options.statePath))?.unresponsiveSince,
    ).toBeUndefined();
    expect(await readFile(calls, "utf8")).toBe("x");
    expect(await runGpuSampler(options)).toContain("60s");
    expect(await readFile(calls, "utf8")).toBe("x");
  },
  15000,
);
test("an existing process in any state refuses a start even after the interval and preserves since", async () => {
  const { options, calls } = await fixture();
  const pid = join(options.procRoot, "123");
  await mkdir(pid);
  await writeFile(join(pid, "comm"), "nvidia-smi\n");
  await writeFile(join(pid, "cmdline"), "");
  let now = 1_000_000;
  for (const state of ["D", "Z", "S", "R"]) {
    await writeFile(join(pid, "stat"), `123 (nvidia-smi) ${state}`);
    const at = now;
    expect(await runGpuSampler({ ...options, now: () => at })).toContain(
      state === "D" ? "slow sample" : "unresponsive",
    );
    expect(await Bun.file(calls).exists()).toBe(false);
    now += 60_001;
  }
  expect((await readGpuState(options.statePath))?.unresponsiveSince).toBe(
    1_060_001,
  );
});
linuxTest(
  "host inventory detects a real hanging fake executable [needs Linux /proc]",
  async () => {
    const { binary, options, calls } = await fixture(true);
    const child = Bun.spawn([binary], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: 5000,
    });
    await using _child = {
      [Symbol.asyncDispose]: async () => {
        child.kill("SIGKILL");
        await child.exited;
      },
    };
    {
      const deadline = performance.now() + 2000;
      while (!(await Bun.file(calls).exists()) && performance.now() < deadline)
        await Bun.sleep(10);
      expect(await hostHasNvidiaSmi()).toBe(true);
      expect(await runGpuSampler({ ...options, procRoot: "/proc" })).toContain(
        "nvidia-smi exists",
      );
      expect(await readFile(calls, "utf8")).toBe("x");
    }
  },
);
test("readers serve only fresh state and preserve an explicit unresponsive verdict", async () => {
  const { options } = await fixture();
  const now = 1_000_000;
  await Bun.write(options.statePath, JSON.stringify(ownerState(now)));
  expect(
    await readGpuState(options.statePath).then((state) =>
      gpuReadFromState(state, now),
    ),
  ).toMatchObject({
    value: { memTotalGiB: 12 },
  });
  expect(
    await readGpuState(options.statePath).then((state) =>
      gpuReadFromState(state, now + 120_001),
    ),
  ).toMatchObject({
    error: { message: "stale (GPU sample expired)" },
  });
  expect(gpuReadFromState(ownerState(now), now - 60_000).isErr()).toBe(true);
  expect(
    gpuReadFromState({ ...ownerState(now), unresponsiveSince: now }, now),
  ).toMatchObject({
    error: {
      message:
        "GPU stall recorded since 1970-01-01T00:16:40Z (evidence unavailable)",
    },
  });
  await Bun.write(options.statePath, "corrupt");
  expect(await readGpuState(options.statePath)).toBeUndefined();
});
test("an abandoned owner lock is never expired by age", async () => {
  const { options, calls } = await fixture();
  await mkdir(`${options.statePath}.lock`);
  expect(await runGpuSampler(options)).toContain("sampler lock exists");
  expect(await Bun.file(calls).exists()).toBe(false);
});

async function crashedLock(statePath: string, pid: number) {
  const lock = `${statePath}.lock`;
  await mkdir(lock);
  await Bun.write(
    join(lock, "owner.json"),
    JSON.stringify({ pid, token: randomUUID() }),
  );
}
test("a recorded live owner is never reclaimed even without a driver process", async () => {
  const { options, calls } = await fixture();
  await crashedLock(options.statePath, process.pid);
  expect(await runGpuSampler(options)).toContain("sampler lock exists");
  expect(await Bun.file(calls).exists()).toBe(false);
});
test("dead-owner recovery still refuses any surviving nvidia-smi process", async () => {
  const { options, calls } = await fixture();
  await crashedLock(options.statePath, 2147483647);
  const pid = join(options.procRoot, "123");
  await mkdir(pid);
  await Bun.write(join(pid, "comm"), "nvidia-smi\n");
  await Bun.write(join(pid, "cmdline"), "");
  expect(await runGpuSampler(options)).toContain("sampler lock exists");
  expect(await Bun.file(calls).exists()).toBe(false);
});
linuxTest(
  "concurrent reclaimers of a dead owner still start only one hanging driver [needs Linux /proc]",
  async () => {
    const { options, calls, dir } = await fixture(true);
    await crashedLock(options.statePath, 2147483647);
    const module = join(REPO_ROOT, "tools/shared/src/gpu-sampler.ts");
    const script = `import { runGpuSampler } from ${JSON.stringify(module)}; process.stdout.write(await runGpuSampler(${JSON.stringify({ ...options, timeoutMs: 1000 })}));`;
    const results = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const child = Bun.spawn([process.execPath, "-e", script], {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 8000,
        });
        const [out, stderr, exit] = await Promise.all([
          child.stdout.text(),
          child.stderr.text(),
          child.exited,
        ]);
        expect(exit, stderr).toBe(0);
        return out;
      }),
    );
    expect(results.filter((value) => value === "slow sample")).toHaveLength(1);
    expect(await Bun.file(calls).text()).toBe("x");
    expect(
      (await readdir(dir)).filter((name) => name.includes(".dead-")),
    ).toHaveLength(1);
    expect(await runGpuSampler(options)).toContain("60s");
  },
  15000,
);
linuxTest(
  "dead owner and absent driver allow recovery without discarding cooldown [needs Linux /proc]",
  async () => {
    const { options, calls } = await fixture();
    const now = 1_000_000;
    await Bun.write(options.statePath, JSON.stringify(ownerState(now)));
    await crashedLock(options.statePath, 2147483647);
    expect(await runGpuSampler({ ...options, now: () => now + 1 })).toContain(
      "60s",
    );
    expect(await Bun.file(calls).exists()).toBe(false);
    expect(await runGpuSampler({ ...options, now: () => now + 60_001 })).toBe(
      "sampled",
    );
    expect(await Bun.file(calls).text()).toBe("x");
  },
);

linuxTest(
  "dxg episode snapshots retain a long wait and its owner [needs Linux /proc]",
  async () => {
    const { options, dir } = await fixture();
    const logPath = join(dir, "dxg.jsonl");
    await procThread(options.procRoot, 100, 101, 700);
    await recordDxgEpisodes(
      { procRoot: options.procRoot, logPath },
      1_000,
      true,
    );
    await recordDxgEpisodes(
      { procRoot: options.procRoot, logPath },
      61_000,
      false,
    );
    const episodes = (await dxgLog(logPath)).filter(
      (line) => line.kind === "episode",
    );
    expect(episodes.at(-1)).toMatchObject({
      firstSeen: 1_000,
      lastSeen: 61_000,
      durationMs: 60_000,
      tgid: 100,
      tid: 101,
      starttime: "700",
      comm: "fixture worker",
      unit: "session-c11.scope",
      probeSucceeded: false,
      closed: false,
    });
  },
);

linuxTest(
  "short repeated dxg waits form distinct episodes [needs Linux /proc]",
  async () => {
    const { options, dir } = await fixture();
    const logPath = join(dir, "dxg.jsonl");
    await procThread(options.procRoot, 200, 200, 800);
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 100, true);
    await writeFile(
      join(options.procRoot, "200/task/200/wchan"),
      "futex_wait\n",
    );
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 200, true);
    await writeFile(join(options.procRoot, "200/task/200/wchan"), "dxg_wait\n");
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 300, true);
    const episodes = (await dxgLog(logPath)).filter(
      (line) => line.kind === "episode",
    );
    expect(episodes.filter((line) => line.closed)).toHaveLength(1);
    expect(episodes.at(-1)).toMatchObject({
      firstSeen: 300,
      lastSeen: 300,
      closed: false,
    });
    expect(episodes.at(-1)?.episodeId).not.toBe(episodes[0]?.episodeId);
  },
);

linuxTest(
  "TID reuse with a different starttime closes the old episode [needs Linux /proc]",
  async () => {
    const { options, dir } = await fixture();
    const logPath = join(dir, "dxg.jsonl");
    await procThread(options.procRoot, 300, 301, 900);
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 100, true);
    await procThread(options.procRoot, 300, 301, 901);
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 200, true);
    const episodes = (await dxgLog(logPath)).filter(
      (line) => line.kind === "episode",
    );
    expect(episodes.at(-2)).toMatchObject({ starttime: "900", closed: true });
    expect(episodes.at(-1)).toMatchObject({
      starttime: "901",
      firstSeen: 200,
      closed: false,
    });
  },
);

linuxTest(
  "a complete scan closes an episode after its thread exits [needs Linux /proc]",
  async () => {
    const { options, dir } = await fixture();
    const logPath = join(dir, "dxg.jsonl");
    await procThread(options.procRoot, 400, 401, 1000);
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 100, true);
    await rm(join(options.procRoot, "400/task/401"), { recursive: true });
    const scan = await recordDxgEpisodes(
      { procRoot: options.procRoot, logPath },
      250,
      true,
    );
    expect(scan.complete).toBe(true);
    expect((await dxgLog(logPath)).at(-1)).toMatchObject({
      kind: "episode",
      firstSeen: 100,
      lastSeen: 100,
      durationMs: 0,
      closed: true,
    });
  },
);

linuxTest(
  "count budget exhaustion is recorded as incomplete and does not close open episodes [needs Linux /proc]",
  async () => {
    const { options, dir } = await fixture();
    const logPath = join(dir, "dxg.jsonl");
    await procThread(options.procRoot, 500, 500, 1100);
    await recordDxgEpisodes({ procRoot: options.procRoot, logPath }, 100, true);
    await procThread(options.procRoot, 500, 501, 1101);
    const scan = await recordDxgEpisodes(
      { procRoot: options.procRoot, logPath, tasksMax: 1 },
      200,
      false,
    );
    expect(scan.complete).toBe(false);
    expect(scan.reason).toBe("task count budget exhausted");
    const log = await dxgLog(logPath);
    expect(log.at(-2)).toMatchObject({
      kind: "scan",
      complete: false,
      probeSucceeded: false,
    });
    expect(
      log
        .filter((line) => line.kind === "episode")
        .every((line) => !line.closed),
    ).toBe(true);
  },
);

linuxTest(
  "the sampler logs dxg with the existing successful GPU probe and makes one driver call [needs Linux /proc]",
  async () => {
    const { options, calls, dir } = await fixture();
    await procThread(options.procRoot, 600, 601, 1200);
    const logPath = join(dir, "dxg.jsonl");
    expect(
      await runGpuSampler({
        ...options,
        dxgLogPath: logPath,
        now: () => 1_000_000,
      }),
    ).toBe("sampled");
    expect(await readFile(calls, "utf8")).toBe("x");
    expect((await dxgLog(logPath)).at(-1)).toMatchObject({
      kind: "episode",
      probeSucceeded: true,
    });
  },
);

const identityStatText = (pid: number) =>
  `${pid} (worker (nested)) S ${Array.from({ length: 18 }, () => "0").join(" ")} 12345 0`;
linuxTest(
  "ordinary writer publishes bounded local provenance without claiming driver binding [needs Linux /proc]",
  async () => {
    const { options, calls } = await fixture();
    const at = 1_000_000;
    const identityIo = {
      read: async (path: string) => {
        await Promise.resolve();
        if (path.endsWith("boot_id")) return "fake-boot";
        const pid = path.includes("/self/") ? process.pid : 42;
        if (path.endsWith("stat")) return identityStatText(pid);
        return `Pid:\t${pid}\nTgid:\t${pid}\nNSpid:\t${pid}\t7\n`;
      },
      readlink: () => Promise.resolve("pid:[987]"),
    };
    expect(await runGpuSampler({ ...options, identityIo, now: () => at })).toBe(
      "sampled",
    );
    const state = await readGpuState(options.statePath);
    expect(state?.processes).toStrictEqual([{ pid: 42, usedMiB: 512 }]);
    expect(state?.processIdentity).toMatchObject({
      version: 1,
      sampleAt: at,
      driverBinding: "unknown",
      bootId: { status: "read", value: "fake-boot" },
      processes: [
        {
          rawDriverPid: 42,
          status: "read",
          local: { pid: 42, tgid: 42, nspid: [42, 7], starttime: "12345" },
        },
      ],
    });
    expect(await Bun.file(calls).text()).toBe("x");
    expect(
      await runGpuSampler({ ...options, identityIo, now: () => at + 1 }),
    ).toContain("60s");
    expect(await Bun.file(calls).text()).toBe("x");
    await writeFile(join(options.slotDirectory, "gpu.0.0"), "");
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ locks: [{ path: join(options.slotDirectory, "gpu.0.0"), pid: 9 }] }))});\n`,
    );
    let pauseReads = 0;
    expect(
      await runGpuSampler({
        ...options,
        identityIo: {
          read: () => {
            pauseReads++;
            return Promise.resolve("unexpected");
          },
          readlink: identityIo.readlink,
        },
        now: () => at + 60_000,
      }),
    ).toContain("paused");
    expect(pauseReads).toBe(0);
    expect(
      (await readGpuState(options.statePath))?.processIdentity,
    ).toStrictEqual(state?.processIdentity);
    expect(await Bun.file(calls).text()).toBe("x");
    await writeFile(
      options.lslocksPath,
      `#!${process.execPath}\nprocess.stdout.write('{"locks":[]}');\n`,
    );
    await writeFile(
      join(options.path, "nvidia-smi"),
      `#!${process.execPath}\nprocess.exit(3);\n`,
    );
    expect(
      await runGpuSampler({ ...options, identityIo, now: () => at + 120_000 }),
    ).toBe("slow sample");
    expect(
      (await readGpuState(options.statePath))?.processIdentity,
    ).toStrictEqual(state?.processIdentity);
  },
);
