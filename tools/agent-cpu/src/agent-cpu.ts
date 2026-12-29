#!/usr/bin/env bun
import { ending } from "@dotfiles/shared/src/program.ts";
import { discard } from "@dotfiles/shared/src/peek.ts";
import { readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { cli as cleyeCli } from "cleye";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import cliPackage from "#root/package.json";
import { produceMac } from "#src/macos.ts";
import {
  sessionId,
  type Proc,
  type Vendor,
  rss,
  type Options,
  nvidia,
  optional,
  read,
  vendorOf,
  runStarts,
  type Row,
  workers,
  runsWithDispatcher,
} from "#src/agents.ts";

/** How long to wait between the two readings. What passed is longer, by seconds where memory is short, so nothing is divided by this. */
const WINDOW = 2000;

/** Percent of one core, for work of `busyMs` done in `elapsedMs`. */
const pctOfCore = (busyMs: number, elapsedMs: number): number =>
  elapsedMs > 0 ? (Math.max(0, busyMs) / elapsedMs) * 100 : 0;

type Sample = {
  processes: Map<number, Proc>;
  host: number;
  idle: number;
  cores: number;
  readAt: number;
  units: Map<string, { micros: number; readAt: number }>;
  unitPaths: Map<string, string>;
};

/**
 * What each process there at the end used in between, in percent of one core, with the commands that it ran and that ended. Most work is
 * done by such commands: no reading finds them, or only the first.
 */
function pctOfProcesses(
  first: Sample,
  second: Sample,
  hz: number,
): Map<number, number> {
  const livesOn = (p: Proc) => second.processes.get(p.pid)?.start === p.start;
  // What an ended process had used before the first reading comes back in the time of whoever above it lived on, and is not of this window.
  const earlier = new Map<number, number>();
  for (const ended of first.processes.values()) {
    if (livesOn(ended)) continue;
    const seen = new Set([ended.pid]);
    let heir = first.processes.get(ended.parent);
    while (heir !== undefined && !livesOn(heir) && !seen.has(heir.pid)) {
      seen.add(heir.pid);
      heir = first.processes.get(heir.parent);
    }
    if (heir !== undefined)
      earlier.set(
        heir.pid,
        (earlier.get(heir.pid) ?? 0) + ended.ticks + ended.reaped,
      );
  }
  const newest = Math.max(
    ...first.processes.values().map((p) => Number(p.start)),
  );
  return new Map(
    second.processes.values().map((p) => {
      const found = first.processes.get(p.pid);
      const old =
        found?.start === p.start
          ? found
          : { ticks: 0, reaped: 0, readAt: first.readAt };
      // Older than one that was found: the first reading missed it, and what it used since then is not known.
      if (old !== found && Number(p.start) < newest) return [p.pid, 0];
      const ended = p.reaped - old.reaped - (earlier.get(p.pid) ?? 0);
      const ticks = Math.max(0, p.ticks - old.ticks) + Math.max(0, ended);
      return [p.pid, pctOfCore((ticks / hz) * 1000, p.readAt - old.readAt)];
    }),
  );
}

function pctOfUnit(first: Sample, second: Sample, unit: string): number {
  const end = second.units.get(unit);
  if (end === undefined) return 0;
  // A unit that was not there yet has used all it has since then.
  const begin = first.units.get(unit) ?? { micros: 0, readAt: first.readAt };
  return pctOfCore(
    (end.micros - begin.micros) / 1000,
    end.readAt - begin.readAt,
  );
}

const defaults = (): Options => ({
  proc: "/proc",
  cgroup: "/sys/fs/cgroup",
  home: process.env["HOME"] ?? "",
  hz: 100,
  now: () => Temporal.Now.instant().toString(),
  clock: () => performance.now(),
  sleep: (ms) => Bun.sleep(ms),
  agx: "agx",
  timeout: 15000,
  nvidia: "nvidia-smi",
  nvidiaTimeout: 5000,
});

async function sample(options: Options, rows: Row[]): Promise<Sample | null> {
  const [stat, names] = await Promise.all([
    read(join(options.proc, "stat")),
    readdir(options.proc),
  ]);
  const readAt = options.clock();
  const cpuLines = stat.split("\n");
  const totalLine = cpuLines.find((line) => line.startsWith("cpu "));
  if (totalLine === undefined) return null;
  const parsedTimes = z
    .array(z.number())
    .min(4)
    .safeParse(totalLine.trim().split(/\s+/u).slice(1).map(Number));
  if (!parsedTimes.success) return null;
  const times = parsedTimes.data;
  const host = times.slice(0, 8).reduce((a, b) => a + b, 0);
  const idle = (times[3] ?? 0) + (times[4] ?? 0);
  const processes = new Map<number, Proc>();
  await Promise.all(
    names
      .filter((name) => /^[1-9]\d*$/u.test(name))
      .map(async (name) => {
        const base = join(options.proc, name);
        const [{ s, readAt: procReadAt }, command, groupText] =
          await Promise.all([
            optional(join(base, "stat")).then((text) => ({
              s: text,
              readAt: options.clock(),
            })),
            optional(join(base, "cmdline")),
            optional(join(base, "cgroup")),
          ]);
        const close = s.lastIndexOf(")");
        if (close < 0) return;
        const fields = s
          .slice(close + 1)
          .trim()
          .split(/\s+/u);
        const parent = Number(fields[1]);
        const ticks = Number(fields[11]) + Number(fields[12]);
        const reaped = Number(fields[13]) + Number(fields[14]);
        const start = fields[19];
        if (
          !Number.isFinite(parent) ||
          !Number.isFinite(ticks) ||
          !Number.isFinite(reaped) ||
          start === undefined
        )
          return;
        const args = command.split("\0").filter(Boolean);
        const group =
          groupText
            .split("\n")
            .find((line) => line.startsWith("0::"))
            ?.slice(3) ?? "";
        const unit = group
          .split("/")
          .findLast((part) => part.endsWith(".service"));
        const proc: Proc = {
          pid: Number(name),
          parent,
          ticks,
          reaped,
          readAt: procReadAt,
          start,
          name: basename(args[0] ?? s.slice(s.indexOf("(") + 1, close)),
          args,
          group,
        };
        const vendor = vendorOf(args);
        if (vendor !== undefined) proc.vendor = vendor;
        if (unit !== undefined) proc.unit = unit;
        processes.set(proc.pid, proc);
      }),
  );
  const groups = new Map<string, string>();
  for (const proc of processes.values()) {
    proc.group
      .split("/")
      .filter((value) => /^agt_.*\.service$/u.test(value))
      .forEach((part) => {
        groups.set(
          part,
          proc.group.slice(0, proc.group.indexOf(part) + part.length),
        );
      });
  }
  for (const row of rows) {
    const unit = row.lease?.unit;
    if (unit !== null && unit !== undefined && !groups.has(unit)) {
      // Standard user systemd slice, used when the unit has no visible process.
      const uid = process.getuid?.() ?? 1000;
      groups.set(
        unit,
        `user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}`,
      );
    }
  }
  const units: Sample["units"] = new Map();
  await Promise.all(
    [...groups].map(async ([unit, group]) => {
      const raw = await optional(join(options.cgroup, group, "cpu.stat"));
      const match = /^usage_usec\s+(\d+)/mu.exec(raw);
      if (match?.[1] !== undefined)
        units.set(unit, {
          micros: Number(match[1]),
          readAt: options.clock(),
        });
    }),
  );
  return {
    processes,
    host,
    idle,
    readAt,
    cores: cpuLines.filter((line) => /^cpu\d+\s/u.test(line)).length,
    units,
    unitPaths: groups,
  };
}

function parseGpu(raw: string | null) {
  if (raw === null) return null;
  const values = new Map<number, number>();
  if (raw.trim() === "") return values;
  for (const line of raw.trim().split("\n")) {
    const fields = line.split(",").map((value) => Number(value.trim()));
    const pid = fields[0];
    const memory = fields[1];
    if (
      pid === undefined ||
      memory === undefined ||
      !Number.isInteger(pid) ||
      !Number.isFinite(memory) ||
      memory < 0
    )
      return null;
    values.set(pid, memory * 1048576);
  }
  return values;
}
function parseHostGpu(raw: string | null) {
  if (raw === null) return null;
  const rows = raw
    .trim()
    .split("\n")
    .map((line) => line.split(",").map((value) => Number(value.trim())));
  if (
    rows.length === 0 ||
    rows.some(
      (row) =>
        row.length !== 2 || row.some((n) => !Number.isFinite(n) || n < 0),
    )
  )
    return null;
  return {
    used: rows.reduce((sum, row) => sum + (row[0] ?? 0), 0) * 1048576,
    total: rows.reduce((sum, row) => sum + (row[1] ?? 0), 0) * 1048576,
  };
}

function hostMemory(raw: string) {
  const total = /^MemTotal:\s+(\d+)\s+kB$/mu.exec(raw)?.[1];
  const available = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(raw)?.[1];
  if (total === undefined || available === undefined) return null;
  const totalKb = Number(total);
  const availableKb = Number(available);
  if (
    !Number.isSafeInteger(totalKb) ||
    !Number.isSafeInteger(availableKb) ||
    availableKb > totalKb
  )
    return null;
  return {
    ram_bytes: (totalKb - availableKb) * 1024,
    ram_total_bytes: totalKb * 1024,
  };
}

export async function produce(options: Options) {
  if (options.platform === "darwin") return produceMac(options);
  const listed = await workers(options);
  const { rows } = listed;
  const first = await sample(options, rows ?? []);
  if (first === null) return null;
  await options.sleep(WINDOW);
  const second = await sample(options, rows ?? []);
  if (second === null) return null;
  const at = options.now();
  const [computeRaw, hostGpuRaw, meminfo] = await Promise.all([
    nvidia(options, "compute"),
    nvidia(options, "host"),
    read(join(options.proc, "meminfo")),
  ]);
  const gpuByPid = parseGpu(computeRaw);
  const hostGpu = parseHostGpu(hostGpuRaw);
  const hostRam = hostMemory(meminfo);
  if (hostRam === null) return null;
  const gpuAvailable = gpuByPid !== null && hostGpu !== null;
  const ramByAgent = new Map<number, number>();
  const vramByAgent = new Map<number, number>();
  const ramByLabel = new Map<string, number>();
  const vramByUnit = new Map<string, number>();
  const unitRam = new Map<string, number>();
  const processOwner = (proc: Proc) => {
    let ancestor: Proc | undefined = proc;
    const seen = new Set<number>();
    while (
      ancestor !== undefined &&
      ancestor.vendor === undefined &&
      !seen.has(ancestor.pid)
    ) {
      seen.add(ancestor.pid);
      ancestor = second.processes.get(ancestor.parent);
    }
    return ancestor?.vendor === undefined ? undefined : ancestor;
  };
  await Promise.all(
    [...second.processes.values()].map(async (proc) => {
      proc.rss = await rss(options, proc);
    }),
  );
  for (const proc of second.processes.values()) {
    const workerUnit = proc.group
      .split("/")
      .find((part) => /^agt_.*\.service$/u.test(part));
    const owner = processOwner(proc);
    if (workerUnit !== undefined) {
      vramByUnit.set(
        workerUnit,
        (vramByUnit.get(workerUnit) ?? 0) + (gpuByPid?.get(proc.pid) ?? 0),
      );
      continue;
    }
    if (owner !== undefined) {
      ramByAgent.set(
        owner.pid,
        (ramByAgent.get(owner.pid) ?? 0) + (proc.rss ?? 0),
      );
      vramByAgent.set(
        owner.pid,
        (vramByAgent.get(owner.pid) ?? 0) + (gpuByPid?.get(proc.pid) ?? 0),
      );
    } else {
      const label =
        proc.unit ?? `${proc.parent === 1 ? "orphan:" : ""}${proc.name}`;
      ramByLabel.set(label, (ramByLabel.get(label) ?? 0) + (proc.rss ?? 0));
    }
  }
  for (const [unit, group] of second.unitPaths) {
    const raw = await optional(join(options.cgroup, group, "memory.current"));
    const value = Number(raw.trim());
    if (Number.isSafeInteger(value) && value >= 0) unitRam.set(unit, value);
  }
  const agents = [...second.processes.values()].filter(
    (p) =>
      p.vendor !== undefined &&
      !p.group.split("/").some((s) => /^agt_.*\.service$/u.test(s)),
  );
  const used = pctOfProcesses(first, second, options.hz);
  const usage = new Map<number, number>();
  const unowned = new Map<string, number>();
  for (const p of second.processes.values()) {
    const pct = used.get(p.pid) ?? 0;
    if (p.group.split("/").some((s) => /^agt_.*\.service$/u.test(s))) continue;
    let ancestor: Proc | undefined = p;
    const seen = new Set<number>();
    while (
      ancestor !== undefined &&
      ancestor.vendor === undefined &&
      !seen.has(ancestor.pid)
    ) {
      seen.add(ancestor.pid);
      ancestor = second.processes.get(ancestor.parent);
    }
    if (ancestor?.vendor !== undefined)
      usage.set(ancestor.pid, (usage.get(ancestor.pid) ?? 0) + pct);
    else {
      const label = p.unit ?? `${p.parent === 1 ? "orphan:" : ""}${p.name}`;
      unowned.set(label, (unowned.get(label) ?? 0) + pct);
    }
  }
  const sessions: {
    session_id: string;
    vendor: Vendor;
    pid: number;
    cpu_pct: number;
    ram_bytes: number;
    vram_bytes: number | null;
    workers: {
      count: number;
      cpu_pct: number;
      ram_bytes: number;
      vram_bytes: number | null;
      runs: { id: string; started_at: string }[];
    } | null;
  }[] = [];
  const unresolved_agents: {
    pid: number;
    vendor: Vendor;
    cpu_pct: number;
    ram_bytes: number;
    vram_bytes: number | null;
  }[] = [];
  for (const agent of agents) {
    if (agent.vendor === undefined) continue;
    const id = await sessionId(agent, options);
    const base = {
      pid: agent.pid,
      vendor: agent.vendor,
      cpu_pct: Math.round(usage.get(agent.pid) ?? 0),
      ram_bytes: ramByAgent.get(agent.pid) ?? 0,
      vram_bytes: gpuAvailable ? (vramByAgent.get(agent.pid) ?? 0) : null,
    };
    if (id === undefined) {
      unresolved_agents.push(base);
      continue;
    }
    const owned = rows?.filter((row) => row.dispatcher_session === id);
    const unitNames = new Set(
      owned
        ?.map((row) => row.lease?.unit)
        .flatMap((unit) => (unit === null || unit === undefined ? [] : [unit])),
    );
    const workersCpu = [...unitNames].reduce(
      (sum, unit) => sum + pctOfUnit(first, second, unit),
      0,
    );
    let workersRam = 0;
    let workersVram = 0;
    for (const unit of unitNames) {
      workersRam += unitRam.get(unit) ?? 0;
      workersVram += vramByUnit.get(unit) ?? 0;
    }
    let workerStats: {
      count: number;
      cpu_pct: number;
      ram_bytes: number;
      vram_bytes: number | null;
      runs: { id: string; started_at: string }[];
    } | null = null;
    if (owned !== undefined) {
      const workersVramBytes = gpuAvailable ? workersVram : null;
      workerStats = {
        count: owned.length,
        cpu_pct: Math.round(workersCpu),
        ram_bytes: workersRam,
        vram_bytes: workersVramBytes,
        runs: runStarts(owned),
      };
    }
    sessions.push({
      session_id: id,
      ...base,
      workers: workerStats,
    });
  }
  return {
    schema: 2,
    at,
    window_ms: Math.round(second.readAt - first.readAt),
    host: {
      cpu_pct: Math.round(
        pctOfCore(
          ((second.host - first.host - (second.idle - first.idle)) /
            options.hz) *
            1000,
          second.readAt - first.readAt,
        ),
      ),
      cores: second.cores,
      ...hostRam,
      vram_bytes: gpuAvailable ? hostGpu.used : null,
      vram_total_bytes: gpuAvailable ? hostGpu.total : null,
    },
    agx: rows === null ? "unavailable" : "ok",
    ...(listed.rows === null ? { agx_why: listed.why } : {}),
    // Every running run with its dispatcher, straight from agx: a reader counts a session's workers
    // by session id, without depending on which process this sampler attributed to that session.
    running_runs: rows === null ? null : runsWithDispatcher(rows),
    sessions,
    unresolved_agents,
    unowned: [...unowned]
      .map(([label, value]) => ({
        label,
        cpu_pct: Math.round(value),
        ram_bytes: ramByLabel.get(label) ?? 0,
      }))
      .filter((row) => row.cpu_pct >= 5)
      .toSorted((a, b) => b.cpu_pct - a.cpu_pct)
      .slice(0, 3),
  };
}
export async function run(
  out: string,
  options: Options,
  stdout: (s: string) => void = (s) => process.stdout.write(s),
  replace: typeof rename = rename,
) {
  let temp: string | undefined;
  return Promise.try(async () => {
    const document = await produce(options);
    if (document === null) {
      process.stderr.write(
        options.platform === "darwin"
          ? "agent-cpu: invalid resource sample\n"
          : "agent-cpu: invalid /proc/stat\n",
      );
      return 1;
    }
    const data = `${JSON.stringify(document)}\n`;
    temp = join(dirname(out), `.${basename(out)}.${crypto.randomUUID()}.tmp`);
    await writeFile(temp, data, { flag: "wx" });
    await replace(temp, out);
    temp = undefined;
    stdout(data);
    return 0;
  }).catch(async (error: unknown) => {
    if (temp !== undefined) await discard(temp);
    process.stderr.write(`agent-cpu: ${String(error)}\n`);
    return 1;
  });
}
async function main() {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    process.stderr.write("agent-cpu: unsupported platform\n");
    return 1;
  }
  // The shared CLI surface: -V/--version, plain --help, and a typed error for an unknown flag.
  const parsed = standardCli(cleyeCli, cliPackage, () => process.argv.slice(2))(
    {
      strictFlags: true,
      name: "agent-cpu",
      parameters: [],
      flags: {
        out: {
          type: String,
          description: "Path the sample is written to (atomically)",
        },
      },
      help: {
        description: "Sample per-agent CPU use and write one snapshot file",
      },
    },
  );
  const out = parsed.flags.out;
  if (out === undefined || out === "" || parsed._.length > 0) {
    process.stderr.write("usage: agent-cpu --out <path>\n");
    return 1;
  }
  const options = defaults();
  options.platform = process.platform;
  if (process.platform === "darwin") return run(out, options);
  const { stdout: ticks, code } = await ending(["getconf", "CLK_TCK"], {
    timeoutMs: 2000,
  });
  const hz = Number(ticks.trim());
  if (code !== 0 || !Number.isFinite(hz) || hz <= 0) {
    process.stderr.write("agent-cpu: cannot determine clock ticks\n");
    return 1;
  }
  options.hz = hz;
  return run(out, options);
}
if (import.meta.main)
  process.exitCode = await main().catch((error: unknown) => {
    process.stderr.write(`agent-cpu: ${String(error)}\n`);
    return 1;
  });
