import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readlink, rm } from "node:fs/promises";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINKS, unitSource } from "#root/config-registry.ts";
import { deployTimers, GPU_SAMPLER, link, type Ctx } from "#root/link-dots.ts";
import { refusal } from "#root/tests/refusal.ts";

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(
    scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "gpu-sampler-timer-"));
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
  await standIn(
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
  const env = {
    ...process.env,
    HOME: home,
    DOTFILES: REPO_ROOT,
    PATH: `${bin}:${process.env["PATH"]}`,
    DOCTOR_ONLY: "gpu-sampler",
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
  const doctor = () =>
    run([process.execPath, join(REPO_ROOT, "tools/repo/doctor.ts")]);
  return { home, ctx, calls, writeState, probe, doctor };
}

test("GPU-SAMPLER-TIMER: registry links both units and service invokes only the shared owner", async () => {
  const f = await fixture();
  for (const unit of ["gpu-sampler.service", "gpu-sampler.timer"]) {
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
    join(REPO_ROOT, "tools/shared/gpu-sampler.service"),
  ).text();
  expect(
    service.split("\n").filter((line) => line.startsWith("Exec")),
  ).toStrictEqual([
    "ExecStart=/usr/bin/env bun %h/dotfiles/tools/shared/src/gpu-sampler.ts",
  ]);
  expect(service).toContain("StandardOutput=journal");
  expect(service).toContain("TimeoutStartSec=30s");
  expect(service).not.toContain("nvidia-smi");
  const timer = await Bun.file(
    join(REPO_ROOT, "tools/shared/gpu-sampler.timer"),
  ).text();
  expect(timer).toContain("OnBootSec=15s");
  expect(timer).toContain("OnUnitInactiveSec=60s");
  expect(timer).toContain("Unit=gpu-sampler.service");
  expect(
    refusal(await deployTimers(f.ctx, GPU_SAMPLER, f.probe, true)),
  ).toBeUndefined();
  expect(await Bun.file(f.calls).text()).toBe(
    "--user daemon-reload\n--user enable gpu-sampler.timer\n",
  );
  // Timer activation is owned by the registry-wide deployment pass.
  await f.writeState("active");
  expect((await f.doctor()).code).toBe(0);
});

test("GPU-SAMPLER-TIMER: doctor CLI fails on an inactive timer and on last-run failures", async () => {
  const f = await fixture();
  const inactive = await f.doctor();
  const darwin = process.platform === "darwin";
  expect(inactive.code).toBe(darwin ? 0 : 1);
  expect(inactive.out.includes("SKIP  gpu-sampler  Linux only")).toBe(darwin);
  if (darwin) return;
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

test("GPU-SAMPLER-TIMER: check mode, macOS and hosts without systemd do not enable a timer", async () => {
  const f = await fixture();
  expect(
    refusal(
      await deployTimers(
        { ...f.ctx, mode: "check" },
        GPU_SAMPLER,
        f.probe,
        true,
      ),
    ),
  ).toBeUndefined();
  expect(
    refusal(
      await deployTimers({ ...f.ctx, os: "mac" }, GPU_SAMPLER, f.probe, true),
    ),
  ).toBeUndefined();
  expect(
    refusal(await deployTimers(f.ctx, GPU_SAMPLER, f.probe, false)),
  ).toBeUndefined();
  expect(await Bun.file(f.calls).exists()).toBe(false);
});

test("GPU-SAMPLER-TIMER: deployment refuses undeclared units and reports enable failure", async () => {
  const f = await fixture();
  expect(
    refusal(await deployTimers(f.ctx, GPU_SAMPLER, f.probe, true)),
  ).toBeInstanceOf(Error);
  expect(await Bun.file(f.calls).exists()).toBe(false);
  for (const unit of ["gpu-sampler.service", "gpu-sampler.timer"])
    link(
      f.ctx,
      unitSource(unit) ?? unit,
      join(f.home, ".config/systemd/user", unit),
    );
  await f.writeState("inactive", "success", 0, "enable");
  expect(
    refusal(await deployTimers(f.ctx, GPU_SAMPLER, f.probe, true))?.message,
  ).toContain("enable gpu-sampler.timer failed");
});
