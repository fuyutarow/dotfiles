import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { test, expect, spyOn } from "bun:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  chmod,
  symlink,
  unlink,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { produce, run } from "#src/agent-cpu.ts";
import { vendorOf, type Options } from "#src/agents.ts";
import { deployMacAgent } from "@dotfiles/repo/link-dots.ts";

const id = "12345678-1234-4234-8234-123456789abc";
async function fixture(mode = "ok", codexCommand = "codex\0") {
  const root = await mkdtemp(join(tmpdir(), "agent-cpu-test-"));
  const proc = join(root, "proc"),
    cgroup = join(root, "cgroup"),
    home = join(root, "home");
  await mkdir(join(home, ".claude", "sessions"), { recursive: true });
  await mkdir(join(cgroup, "app", "agt_one.service"), { recursive: true });
  await mkdir(proc, { recursive: true });
  await writeFile(
    join(cgroup, "app", "agt_one.service", "memory.current"),
    "4096\n",
  );
  await writeFile(
    join(proc, "meminfo"),
    "MemTotal: 1024 kB\nMemAvailable: 256 kB\n",
  );
  await writeFile(
    join(home, ".claude", "sessions", "10.json"),
    JSON.stringify({ sessionId: id }),
  );
  const agx = join(root, "fake-agx");
  let command = `echo '[{"dispatcher_session":"${id}","lease":{"unit":"agt_one.service"}}]'`;
  if (mode === "timeout") command = "exec sleep 5";
  if (mode === "fail") command = "exit 1";
  await writeFile(agx, `#!/bin/sh\necho x >> '${root}/calls'\n${command}\n`);
  await chmod(agx, 0o755);
  const nvidia = join(root, "fake-nvidia");
  await writeFile(
    nvidia,
    `#!/bin/sh\ncase "$1" in\n  --query-compute-apps=*) printf '11, 2\\n12, 3\\n13, 4\\n20, 5\\n' ;;\n  --query-gpu=*) printf '100, 1000\\n200, 2000\\n' ;;\nesac\n`,
  );
  await chmod(nvidia, 0o755);
  async function setSample(end: boolean) {
    await mkdir(proc, { recursive: true });
    await writeFile(
      join(proc, "stat"),
      `cpu ${end ? 300 : 100} 0 0 ${end ? 300 : 100}\ncpu0 1 0 0 1\ncpu1 1 0 0 1\n`,
    );
    const entries = [
      [10, 1, "claude", 20, ""],
      [11, 10, "child", 40, ""],
      [12, 10, "codex", 30, ""],
      [13, 12, "child", 10, ""],
      [20, 10, "worker", 100, "/app/agt_one.service"],
      [30, 1, "alpha", 100, ""],
      [31, 1, "beta", 80, ""],
      [32, 1, "gamma", 60, ""],
      [33, 1, "small", 2, ""],
      [34, 1, "edge", 10, ""],
      [35, 1, "service-process", 20, "/user/demo.service"],
    ] as const;
    for (const [pid, parent, name, ticks, group] of entries) {
      const dir = join(proc, String(pid));
      await mkdir(dir, { recursive: true });
      const fields = [
        "S",
        String(parent),
        ...Array.from({ length: 9 }, () => "0"),
        String(end ? ticks : 0),
        "0",
        ...Array.from({ length: 6 }, () => "0"),
        "1",
      ];
      await writeFile(
        join(dir, "stat"),
        `${pid} (${name}) ${fields.join(" ")}\n`,
      );
      await writeFile(
        join(dir, "cmdline"),
        pid === 12 ? codexCommand : `${name}\0`,
      );
      await writeFile(join(dir, "cgroup"), `0::${group}\n`);
      await writeFile(
        join(dir, "status"),
        `Name:\t${name}\nVmRSS:\t${ticks} kB\n`,
      );
    }
    await writeFile(
      join(cgroup, "app", "agt_one.service", "cpu.stat"),
      `usage_usec ${end ? 1000000 : 0}\n`,
    );
  }
  await setSample(false);
  let elapsed = 0;
  const options: Options = {
    proc,
    cgroup,
    home,
    hz: 100,
    now: () => "2026-01-01T00:00:02Z",
    clock: () => elapsed,
    sleep: async (ms) => {
      elapsed += ms;
      await setSample(true);
    },
    agx,
    timeout: mode === "timeout" ? 1000 : 2000,
    nvidia,
    nvidiaTimeout: 5000,
  };
  return { root, options, reset: () => setSample(false) };
}
test("a sample that took longer than its window is divided by the time it took", async () => {
  const usual = await fixture();
  const late = await fixture();
  // Of a machine that is short of memory: 47 seconds passed between the two readings (2026-12-28).
  const doc = await produce({
    ...late.options,
    sleep: () => late.options.sleep(20_000),
  });
  const expected = await produce(usual.options);
  expect(doc?.window_ms).toBe(20_000);
  expect(expected?.host.cpu_pct).toBe(100);
  expect(doc?.host.cpu_pct).toBe(10);
  expect(doc?.sessions.map(({ cpu_pct }) => cpu_pct)).toStrictEqual(
    expected?.sessions.map(({ cpu_pct }) => cpu_pct / 10) ?? [],
  );
  expect(doc?.sessions[0]?.workers?.cpu_pct).toBe(
    (expected?.sessions[0]?.workers?.cpu_pct ?? 0) / 10,
  );
});
/** The stat line of a process: what it used itself, and what the children used that it waited for. */
async function processStat(
  proc: string,
  [pid, parent, ticks, reaped]: readonly [number, number, number, number],
  start = 1,
) {
  const dir = join(proc, String(pid));
  await mkdir(dir, { recursive: true });
  const fields = ["S", parent, ...Array.from({ length: 9 }, () => 0)];
  const rest = [
    ticks,
    0,
    reaped,
    0,
    ...Array.from({ length: 4 }, () => 0),
    start,
  ];
  await writeFile(
    join(dir, "stat"),
    `${pid} (command) ${[...fields, ...rest].join(" ")}\n`,
  );
}
test("commands that ended or began between the readings count for the session that ran them", async () => {
  const f = await fixture();
  const { proc } = f.options;
  // 40 has run for long and ends in the window; 41 begins and ends in it, so no reading ever sees it; 42 begins and stays.
  await processStat(proc, [40, 11, 500, 0]);
  const doc = await produce({
    ...f.options,
    sleep: async (ms) => {
      await f.options.sleep(ms);
      await unlink(join(proc, "40", "stat"));
      const [ended40, ended41] = [560, 40];
      await processStat(proc, [11, 10, 40, ended40 + ended41]);
      await processStat(proc, [42, 10, 20, 0]);
    },
  });
  const usual = await produce((await fixture()).options);
  // 60 ticks of 40, 40 of 41 and 20 of 42 are 1.2 seconds in a window of two.
  expect(doc?.sessions[0]?.cpu_pct).toBe(
    (usual?.sessions[0]?.cpu_pct ?? 0) + 60,
  );
});
test("an old process that the first reading missed does not bring in what it used in its whole life", async () => {
  const f = await fixture();
  const { proc } = f.options;
  const doc = await produce({
    ...f.options,
    sleep: async (ms) => {
      await f.options.sleep(ms);
      // It started at 0, before the others, which started at 1.
      await processStat(proc, [40, 10, 9000, 0], 0);
    },
  });
  expect(doc?.sessions[0]?.cpu_pct).toBe(30);
});
test("attributes nearest agents, worker cgroups and top unowned", async () => {
  const f = await fixture();
  const doc = await produce(f.options);
  expect(doc).not.toBeNull();
  if (doc === null) return;
  expect(doc.schema).toBe(2);
  expect(doc.host).toStrictEqual({
    cpu_pct: 100,
    cores: 2,
    ram_bytes: 786432,
    ram_total_bytes: 1048576,
    vram_bytes: 314572800,
    vram_total_bytes: 3145728000,
  });
  expect(doc.sessions).toStrictEqual([
    {
      session_id: id,
      pid: 10,
      vendor: "claude",
      cpu_pct: 30,
      ram_bytes: 60 * 1024,
      vram_bytes: 2097152,
      workers: {
        count: 1,
        cpu_pct: 50,
        ram_bytes: 4096,
        vram_bytes: 5242880,
        runs: [],
      },
    },
  ]);
  expect(doc.unresolved_agents).toStrictEqual([
    {
      pid: 12,
      vendor: "codex",
      cpu_pct: 20,
      ram_bytes: 40 * 1024,
      vram_bytes: 7340032,
    },
  ]);
  expect(doc.unowned).toStrictEqual([
    { label: "orphan:alpha", cpu_pct: 50, ram_bytes: 100 * 1024 },
    { label: "orphan:beta", cpu_pct: 40, ram_bytes: 80 * 1024 },
    { label: "orphan:gamma", cpu_pct: 30, ram_bytes: 60 * 1024 },
  ]);
  expect((await readFile(join(f.root, "calls"), "utf8")).trim()).toBe("x");
});
test("resolves a Codex session from its open rollout", async () => {
  const f = await fixture();
  const fd = join(f.options.proc, "12", "fd");
  await mkdir(fd);
  const rollout = join(f.root, "rollout-test.jsonl");
  await writeFile(
    rollout,
    `${JSON.stringify({ type: "session_meta", payload: { id } })}\n`,
  );
  await symlink(rollout, join(fd, "4"));
  const doc = await produce(f.options);
  expect(doc).not.toBeNull();
  if (doc === null) return;
  expect(doc.sessions.find((row) => row.pid === 12)?.session_id).toBe(id);
  expect(doc.unresolved_agents).toStrictEqual([]);
});
test("resolves a resumed Codex process without an open rollout", async () => {
  const f = await fixture("ok", `codex\0resume\0${id}\0`);
  const doc = await produce(f.options);
  expect(doc?.sessions.find((row) => row.pid === 12)).toMatchObject({
    session_id: id,
    vendor: "codex",
    workers: { count: 1, cpu_pct: 50, ram_bytes: 4096 },
  });
  expect(doc?.unresolved_agents).toStrictEqual([]);
});
test("unowned excludes values below five percent", async () => {
  const f = await fixture();
  const withoutLargest = async () => {
    for (const pid of [30, 31, 32])
      await unlink(join(f.options.proc, String(pid), "stat"));
  };
  await withoutLargest();
  const doc = await produce({
    ...f.options,
    sleep: async (ms) => {
      await f.options.sleep(ms);
      await withoutLargest();
    },
  });
  expect(doc).not.toBeNull();
  if (doc === null) return;
  expect(doc.unowned).toStrictEqual([
    { label: "demo.service", cpu_pct: 10, ram_bytes: 20 * 1024 },
    { label: "orphan:edge", cpu_pct: 5, ram_bytes: 10 * 1024 },
  ]);
});
test("nvidia-smi absent makes every VRAM field null", async () => {
  const f = await fixture();
  const doc = await produce({
    ...f.options,
    nvidia: join(f.root, "absent-nvidia"),
  });
  expect(doc?.host.vram_bytes).toBeNull();
  expect(doc?.host.vram_total_bytes).toBeNull();
  expect(doc?.sessions[0]?.vram_bytes).toBeNull();
  expect(doc?.sessions[0]?.workers?.vram_bytes).toBeNull();
  expect(doc?.unresolved_agents[0]?.vram_bytes).toBeNull();
});
test("pid absent from successful GPU query has zero VRAM", async () => {
  const f = await fixture();
  const nvidia = join(f.root, "empty-gpu");
  await writeFile(
    nvidia,
    "#!/bin/sh\ncase \"$1\" in\n  --query-compute-apps=*) : ;;\n  --query-gpu=*) printf '100, 1000\\n' ;;\nesac\n",
  );
  await chmod(nvidia, 0o755);
  const doc = await produce({ ...f.options, nvidia });
  expect(doc?.sessions[0]?.vram_bytes).toBe(0);
});
for (const mode of ["fail", "timeout"])
  test(`agx ${mode} produces null workers`, async () => {
    const f = await fixture(mode);
    // The calls are counted where they are made: a loaded machine may end the time limit before the stub has run a line.
    using spawned = spyOn(Bun, "spawn");
    const doc = await produce(f.options);
    expect(doc).not.toBeNull();
    if (doc === null) return;
    expect(doc.agx).toBe("unavailable");
    expect(doc.sessions[0]?.workers).toBeNull();
    const calls = spawned.mock.calls.filter(
      ([argv]) => Array.isArray(argv) && argv[0] === f.options.agx,
    );
    expect(calls).toHaveLength(1);
  });
test("atomic output, failure and stdout parity", async () => {
  const f = await fixture();
  const path = join(f.root, "out.json");
  let stdout = "";
  expect(
    await run(path, f.options, (s) => {
      stdout += s;
    }),
  ).toBe(0);
  expect(await readFile(path, "utf8")).toBe(stdout);
  await f.reset();
  expect(
    await run(path, { ...f.options, proc: join(f.root, "missing") }, (s) => {
      stdout += s;
    }),
  ).toBe(1);
  expect(await readFile(path, "utf8")).toBe(stdout);
  await f.reset();
  await writeFile(join(f.options.proc, "stat"), "invalid\n");
  expect(await run(path, f.options, () => {})).toBe(1);
  expect(await readFile(path, "utf8")).toBe(stdout);
  await f.reset();
  expect(
    await run(
      path,
      f.options,
      () => {},
      (from) => rename(from, join(f.root, "missing", "out")),
    ),
  ).toBe(1);
  expect(await readFile(path, "utf8")).toBe(stdout);
  await f.reset();
  expect(await run(join(f.root, "missing", "out"), f.options)).toBe(1);
});
test("macOS attributes ps trees and worker lease without proc or cgroups", async () => {
  const f = await fixture();
  const ps = join(f.root, "ps");
  const sample = join(f.root, "sample");
  const vm = join(f.root, "vm");
  const sysctl = join(f.root, "sysctl");
  const lsof = join(f.root, "lsof");
  const codexId = "87654321-4321-4321-8321-cba987654321";
  const rollout = join(f.root, "rollout-test.jsonl");
  await writeFile(
    rollout,
    `${JSON.stringify({ type: "session_meta", payload: { id: codexId } })}\n`,
  );
  await writeFile(ps, `#!/bin/sh\ncat '${sample}'\n`);
  await writeFile(
    vm,
    "#!/bin/sh\nprintf 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\\nPages free: 10.\\nPages inactive: 20.\\nPages speculative: 5.\\n'\n",
  );
  await writeFile(sysctl, "#!/bin/sh\necho 1048576\n");
  await writeFile(lsof, `#!/bin/sh\nprintf 'n%s\\n' '${rollout}'\n`);
  for (const executable of [ps, vm, sysctl, lsof])
    await chmod(executable, 0o755);
  await writeFile(
    f.options.agx,
    `#!/bin/sh\necho '[{"dispatcher_session":"${id}","lease":{"pid":20,"unit":null}}]'\n`,
  );
  const set = (end: boolean) =>
    writeFile(
      sample,
      [
        `10 1 Fri Oct  9 01:13:58 2026 0:0${end ? "1" : "0"}.00 10 claude`,
        `11 10 Fri Oct  9 01:13:58 2026 0:0${end ? "1" : "0"}.00 20 child`,
        `20 10 Fri Oct  9 01:13:58 2026 0:0${end ? "1" : "0"}.00 30 worker`,
        `21 20 Fri Oct  9 01:13:58 2026 0:0${end ? "1" : "0"}.00 40 codex`,
        `30 1 Fri Oct  9 01:13:58 2026 0:0${end ? "1" : "0"}.00 50 codex`,
      ].join("\n"),
    );
  await set(false);
  const doc = await produce({
    ...f.options,
    platform: "darwin",
    proc: "/missing",
    cgroup: "/missing",
    ps,
    vmstat: vm,
    sysctl,
    lsof,
    sleep: async (ms) => {
      await f.options.sleep(ms);
      await set(true);
    },
  });
  expect(doc?.sessions[0]).toStrictEqual({
    session_id: id,
    pid: 10,
    vendor: "claude",
    cpu_pct: 100,
    ram_bytes: 30 * 1024,
    vram_bytes: null,
    workers: {
      count: 1,
      cpu_pct: 100,
      ram_bytes: 70 * 1024,
      vram_bytes: null,
      runs: [],
    },
  });
  expect(doc?.unresolved_agents).toStrictEqual([]);
  expect(doc?.sessions[1]).toStrictEqual({
    session_id: codexId,
    pid: 30,
    vendor: "codex",
    cpu_pct: 50,
    ram_bytes: 50 * 1024,
    vram_bytes: null,
    workers: { count: 0, cpu_pct: 0, ram_bytes: 0, vram_bytes: null, runs: [] },
  });
  expect(doc?.host.ram_bytes).toBe(1048576 - 35 * 4096);
  expect(doc?.host.vram_bytes).toBeNull();
  await writeFile(f.options.agx, "#!/bin/sh\nexit 1\n");
  await set(false);
  const unavailable = await produce({
    ...f.options,
    platform: "darwin",
    ps,
    vmstat: vm,
    sysctl,
    lsof,
    sleep: async (ms) => {
      await f.options.sleep(ms);
      await set(true);
    },
  });
  expect(unavailable?.agx).toBe("unavailable");
  expect(unavailable?.sessions[0]?.workers).toBeNull();
});

test("macOS deploy bootstraps the declared agent-cpu plist", async () => {
  const f = await fixture();
  const dir = join(f.options.home, "Library/LaunchAgents");
  await mkdir(dir, { recursive: true });
  const root = REPO_ROOT;
  const plist = join(dir, "agent-cpu.plist");
  await symlink(join(root, "tools/agent-cpu/agent-cpu.plist"), plist);
  const calls: string[][] = [];
  const result = await deployMacAgent(
    {
      home: f.options.home,
      dotfiles: root,
      os: "mac",
      mode: "safe",
      drift: [],
    },
    "agent-cpu",
    (args) => {
      calls.push(args);
      return Promise.resolve({ code: 0, out: "" });
    },
  );
  expect(result.isOk()).toBe(true);
  expect(calls.map((args) => args[0])).toStrictEqual([
    "print",
    "bootout",
    "bootstrap",
  ]);
  expect(calls[2]?.[2]).toBe(plist);
});

test("a background Claude session whose argv[0] reads 'claude bg-spare' is a claude agent", () => {
  expect(vendorOf(["claude bg-spare", "--bg-spare", "/tmp/x.sock"])).toBe(
    "claude",
  );
  expect(vendorOf(["claude"])).toBe("claude");
  expect(vendorOf(["clauder bg-spare"])).toBeUndefined();
});
