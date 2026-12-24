import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWsGc } from "#root/doctor.ts";
import { LINKS, unitSource } from "#root/config-registry.ts";
import { deployTimers, link, WS_GC, type Ctx } from "#root/link-dots.ts";
import { refusal } from "#root/tests/refusal.ts";

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(
    scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "ws-gc-timer-"));
  scratch.push(home);
  const bin = join(home, "bin");
  await mkdir(bin);
  const state = join(home, "state.json");
  const calls = join(home, "calls");
  const ctx: Ctx = {
    home,
    dotfiles: REPO_ROOT,
    os: "linux",
    mode: "safe",
    drift: [],
  };
  const writeState = (
    active: string,
    result = "success",
    status = 0,
    fail = "",
  ) => Bun.write(state, JSON.stringify({ active, result, status, fail }));
  await writeState("inactive");
  // A real executable fixture drives deployment and the doctor CLI without the host manager.
  await Bun.write(
    join(bin, "systemctl"),
    `#!${process.execPath}
import { appendFile } from "node:fs/promises";
const state = ${JSON.stringify(state)};
const current = await Bun.file(state).json();
const args = process.argv.slice(2);
await appendFile(${JSON.stringify(calls)}, args.join(" ") + "\\n");
const verb = args[1];
if (verb === current.fail) process.exit(9);
if (verb === "is-active") {
  console.log(current.active);
  process.exit(current.active === "active" ? 0 : 3);
}
if (verb === "show") {
  console.log("Result=" + current.result + "\\nExecMainStatus=" + current.status + "\\nActiveState=" + (current.result === "success" ? "inactive" : "failed"));
}
if (verb === "enable") {
  if (args.includes("--now")) current.active = "active";
  await Bun.write(state, JSON.stringify(current));
}
`,
  );
  await chmod(join(bin, "systemctl"), 0o755);
  const env = {
    ...process.env,
    HOME: home,
    DOTFILES: REPO_ROOT,
    PATH: `${bin}:${process.env["PATH"]}`,
    DOCTOR_ONLY: "ws-gc",
  };
  const run = async (cmd: string[]) => {
    const child = Bun.spawn(cmd, {
      env,
      cwd: home,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const [out, err, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    return { code, out: `${out}${err}` };
  };
  const probe = (args: string[]) =>
    run([join(bin, "systemctl"), "--user", ...args]);
  const doctor = async () => {
    if (process.platform !== "darwin")
      return run([process.execPath, join(REPO_ROOT, "tools/repo/doctor.ts")]);
    const finding = await checkWsGc(
      {
        home,
        dotfiles: REPO_ROOT,
        isMac: false,
        isWsl: false,
        isCoreBox: true,
      },
      async (cmd) => {
        const result = await run([join(bin, "systemctl"), ...cmd.slice(1)]);
        return { ...result, err: "", timedOut: false, missing: false };
      },
    );
    return {
      code: finding.verdict === "FAIL" ? 1 : 0,
      out: finding.verdict + " " + finding.detail,
    };
  };
  return { home, ctx, calls, writeState, probe, doctor };
}

test("WS-GC-TIMER: registry links both units and the only service command uses safe unattended flags", async () => {
  const f = await fixture();
  for (const unit of ["ws-gc.service", "ws-gc.timer"]) {
    const row = LINKS.find(([, source]) => source === unitSource(unit));
    expect(row).toStrictEqual([
      "not-mac",
      unitSource(unit) ?? unit,
      `.config/systemd/user/${unit}`,
    ]);
    if (row === undefined) return;
    link(f.ctx, row[1], join(f.home, row[2]));
    expect(await readlink(join(f.home, row[2]))).toBe(join(REPO_ROOT, row[1]));
  }
  const service = await Bun.file(
    join(REPO_ROOT, "agents/agx/ws-gc.service"),
  ).text();
  expect(
    service.split("\n").filter((line) => line.startsWith("Exec")),
  ).toStrictEqual([
    "ExecStart=/usr/bin/env bun %h/dotfiles/tools/repo/ws-gc-log.ts",
  ]);
  expect(service).toContain("StandardOutput=journal");
  expect(service).toContain("StandardError=journal");
  expect(service).not.toContain("--abandoned");
  const timer = await Bun.file(
    join(REPO_ROOT, "agents/agx/ws-gc.timer"),
  ).text();
  // One run takes about 25 minutes of a CPU: once a night, never by the hour.
  expect(timer).toMatch(/^OnCalendar=\*-\*-\* \d\d:\d\d$/mu);
  expect(timer).not.toContain("OnUnitActiveSec");
  expect(timer).toContain("Unit=ws-gc.service");
  expect(
    refusal(await deployTimers(f.ctx, WS_GC, f.probe, true)),
  ).toBeUndefined();
  expect(await Bun.file(f.calls).text()).toBe(
    "--user daemon-reload\n--user enable ws-gc.timer\n",
  );
  // Timer activation is owned by the registry-wide deployment pass.
  await f.writeState("active");
  expect((await f.doctor()).code).toBe(0);
});

test("WS-GC-TIMER: doctor CLI fails on an inactive timer and on last-run failures", async () => {
  const f = await fixture();
  const inactive = await f.doctor();
  expect(inactive.code).toBe(1);
  expect(inactive.out).toContain("FAIL");
  expect(inactive.out).toContain("inactive");
  await f.writeState("active");
  expect((await f.doctor()).code).toBe(0);
  for (const [result, status] of [
    ["exit-code", 1],
    ["timeout", 0],
    ["success", 2],
  ] as const) {
    await f.writeState("active", result, status);
    expect((await f.doctor()).code).toBe(1);
  }
  await f.writeState("active", "success", 0, "show");
  expect((await f.doctor()).code).toBe(1);
});

test("WS-GC-TIMER: check mode, macOS and hosts without systemd do not enable a timer", async () => {
  const f = await fixture();
  expect(
    refusal(
      await deployTimers({ ...f.ctx, mode: "check" }, WS_GC, f.probe, true),
    ),
  ).toBeUndefined();
  expect(
    refusal(await deployTimers({ ...f.ctx, os: "mac" }, WS_GC, f.probe, true)),
  ).toBeUndefined();
  expect(
    refusal(await deployTimers(f.ctx, WS_GC, f.probe, false)),
  ).toBeUndefined();
  expect(await Bun.file(f.calls).exists()).toBe(false);
});

test("WS-GC-TIMER: deployment refuses undeclared units and reports enable failure", async () => {
  const f = await fixture();
  expect(
    refusal(await deployTimers(f.ctx, WS_GC, f.probe, true)),
  ).toBeInstanceOf(Error);
  expect(await Bun.file(f.calls).exists()).toBe(false);
  for (const unit of ["ws-gc.service", "ws-gc.timer"])
    link(
      f.ctx,
      unitSource(unit) ?? unit,
      join(f.home, ".config/systemd/user", unit),
    );
  await f.writeState("inactive", "success", 0, "enable");
  expect(
    refusal(await deployTimers(f.ctx, WS_GC, f.probe, true))?.message,
  ).toContain("enable ws-gc.timer failed");
});

test("WS-GC-TIMER: an agx that would lose the results of a stale workspace collects nothing", async () => {
  const f = await fixture();
  await mkdir(join(f.home, "dotfiles"), { recursive: true });
  const mise = join(f.home, "bin/mise");
  const calls = join(f.home, "calls");
  await Bun.write(
    mise,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nif (process.argv.includes("-V")) process.stdout.write("agx 11.12.1\\n");\nelse appendFileSync(${JSON.stringify(calls)}, "collected");\n`,
  );
  await chmod(mise, 0o755);
  const child = Bun.spawn(
    [process.execPath, join(REPO_ROOT, "tools/repo/ws-gc-log.ts")],
    {
      env: {
        ...process.env,
        HOME: f.home,
        XDG_STATE_HOME: join(f.home, "state"),
        PATH: join(f.home, "bin"),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [err, code] = await Promise.all([child.stderr.text(), child.exited]);
  expect(code).toBe(1);
  expect(err).toContain("agx 11.12.1 is older than 11.13.0");
  expect(await Bun.file(calls).exists()).toBe(false);
});

test("WS-GC-TIMER: wrapper journals both streams and keeps the newest 48 run files", async () => {
  const f = await fixture();
  const state = join(f.home, "state");
  const logs = join(state, "ws-gc");
  await mkdir(logs, { recursive: true });
  for (let i = 0; i < 49; i++) {
    await Bun.write(
      join(
        logs,
        `ws-gc-2020-01-01T00-00-${String(i).padStart(2, "0")}.000Z-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.log`,
      ),
      "old\n",
    );
  }
  await Bun.write(join(logs, "unrelated.log"), "untouched\n");
  // Two that are named, and one that must be left alone.
  for (const repository of [
    "dotfiles",
    "Workspace/research-record-v3",
    "Workspace/coralbase",
  ])
    await mkdir(join(f.home, repository), { recursive: true });
  const mise = join(f.home, "bin/mise");
  await Bun.write(
    mise,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nif (process.argv.includes("-V")) { process.stdout.write("agx 11.13.0\\n"); process.exit(0); }\nappendFileSync(${JSON.stringify(join(f.home, "gc-args.jsonl"))}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stdout.write('{"rows":1}\\n');\nprocess.stderr.write('gc removed /example reason=test\\n');\nprocess.exitCode = 7;\n`,
  );
  await chmod(mise, 0o755);
  const jj = join(f.home, "bin/jj");
  await Bun.write(jj, `#!${process.execPath}\n`);
  await chmod(jj, 0o755);
  const child = Bun.spawn(
    [process.execPath, join(REPO_ROOT, "tools/repo/ws-gc-log.ts")],
    {
      env: {
        ...process.env,
        HOME: f.home,
        XDG_STATE_HOME: state,
        PATH: join(f.home, "bin"),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expect(code).toBe(7);
  const call = (repository: string, ...asked: string[]): string =>
    JSON.stringify([
      "-C",
      join(f.home, "dotfiles"),
      "exec",
      "--",
      "agx",
      "ws",
      "store",
      "--repo",
      join(f.home, repository),
      "--json",
      "--budget-seconds",
      "600",
      "--apply",
      ...asked,
    ]);
  // Only named repositories that exist, each by itself; the first one failing does not stop the second.
  expect(
    (await Bun.file(join(f.home, "gc-args.jsonl")).text()).trim().split("\n"),
  ).toStrictEqual([
    call("dotfiles"),
    call("Workspace/research-record-v3", "--judged-only"),
  ]);
  expect(out).toBe('{"rows":1}\n'.repeat(2));
  expect(err).toBe("gc removed /example reason=test\n".repeat(2));
  const { readdir } = await import("node:fs/promises");
  const names = await readdir(logs);
  expect(names.filter((name) => name.startsWith("ws-gc-")).length).toBe(48);
  expect(names).toContain("unrelated.log");
  const current = names.find(
    (name) => name.startsWith("ws-gc-20") && !name.startsWith("ws-gc-2020"),
  );
  expect(current).toBeDefined();
  if (current === undefined) return;
  const contents = await Bun.file(join(logs, current)).text();
  for (const line of ['{"rows":1}', "gc removed /example reason=test"])
    expect(contents.split("\n").filter((each) => each === line)).toHaveLength(
      2,
    );
});
