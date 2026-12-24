import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployCccDaemon } from "@dotfiles/cocoindex/deploy-daemon.ts";
import { checkCccDaemon } from "#root/doctor.ts";
import { z } from "@dotfiles/hooks/zod.ts";
import { exists } from "@dotfiles/shared/src/files.ts";
import { refusal } from "#root/tests/refusal.ts";

const deploy = (...args: Parameters<typeof deployCccDaemon>) =>
  deployCccDaemon(...args);
async function fixture(enabled = "disabled", active = "inactive") {
  const home = await mkdtemp(join(tmpdir(), "ccc-systemd-"));
  const state = { enabled, active };
  const calls: string[] = [];
  const ctx = { home, dotfiles: REPO_ROOT, os: "linux", mode: "safe" };
  const enableEdge = async () => {
    const dir = join(home, ".config/systemd/user/default.target.wants");
    await mkdir(dir, { recursive: true });
    await symlink(
      "../ccc-daemon.service",
      join(dir, "ccc-daemon.service"),
    ).catch(() => null);
  };
  const run = async (args: string[]) => {
    calls.push(`--user ${args.join(" ")}`);
    const checked = z
      .object({ enabled: z.string(), active: z.string() })
      .safeParse(state);
    if (!checked.success) return { code: 2, out: "invalid fixture state" };
    const current = checked.data;
    const verb = args[0];
    if (verb === "is-active")
      return { code: current.active === "active" ? 0 : 3, out: current.active };
    if (verb === "is-enabled")
      return {
        code:
          current.enabled === "enabled" || current.enabled === "alias" ? 0 : 1,
        out: current.enabled,
      };
    if (verb === "enable") current.enabled = "enabled";
    if (verb === "start") current.active = "active";
    Object.assign(state, current);
    if (verb === "enable") await enableEdge();
    return { code: 0, out: "" };
  };
  const doctor = () =>
    checkCccDaemon(
      {
        home,
        dotfiles: REPO_ROOT,
        isMac: false,
        isWsl: false,
        isCoreBox: true,
      },
      async (cmd) => {
        const result = await run(cmd.slice(2));
        return {
          ...result,
          err: "",
          timedOut: false,
          missing: false,
        };
      },
    );
  return { home, ctx, run, doctor, calls, exists, enableEdge, state };
}

test("deploy migrates the suffix alias, enables default.target without activation; repeated deploy preserves the process and file", async () => {
  const f = await fixture("alias", "active");
  const unit = join(f.home, ".config/systemd/user/ccc-daemon.service");
  await mkdir(join(f.home, ".config/systemd/user"), { recursive: true });
  await symlink(
    join(REPO_ROOT, "config/cocoindex/ccc-daemon.service.wsl"),
    unit,
  );
  await f.enableEdge();
  expect((await f.doctor()).verdict).toBe("FAIL");
  expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
  if (
    !(await f.exists(
      join(
        f.home,
        ".config/systemd/user/default.target.wants/ccc-daemon.service",
      ),
    ))
  ) {
    await f.enableEdge();
  }
  expect((await lstat(unit)).isFile()).toBe(true);
  expect(await readFile(unit, "utf8")).toContain("WantedBy=default.target");
  const firstDoctor = await f.doctor();
  expect(firstDoctor.verdict).toBe("PASS");
  const inode = (await lstat(unit)).ino;
  expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
  expect((await lstat(unit)).ino).toBe(inode);
  const calls = f.calls.join("\n");
  expect(calls).not.toMatch(/--user start /u);
  expect(calls.match(/--user enable /gu)).toHaveLength(2);
  expect(calls).not.toMatch(/\b(stop|restart)\b/u);
}, 30_000);

test.each(["linux", "wsl"])(
  "active but disabled on %s is repaired without starting or restarting",
  async (os) => {
    const f = await fixture("disabled", "active");
    await f.enableEdge();
    expect(
      refusal(await deploy({ ...f.ctx, os }, f.run, true)),
    ).toBeUndefined();
    expect((await f.doctor()).verdict).toBe("PASS");
    expect(f.calls.join("\n")).not.toMatch(/\b(start|stop|restart)\b/u);
  },
  20_000,
);

test("an old enable edge pointing directly at the repo declaration migrates to the real unit", async () => {
  const f = await fixture("alias", "active");
  const dir = join(f.home, ".config/systemd/user/default.target.wants");
  await mkdir(dir, { recursive: true });
  await symlink(
    join(REPO_ROOT, "config/cocoindex/ccc-daemon.service.wsl"),
    join(dir, "ccc-daemon.service"),
  );
  const run = async (args: string[]) => {
    const result = await f.run(args);
    if (args[0] === "enable") {
      await unlink(join(dir, "ccc-daemon.service"));
      await f.enableEdge();
    }
    return result;
  };
  expect(refusal(await deploy(f.ctx, run, true))).toBeUndefined();
  expect(await readlink(join(dir, "ccc-daemon.service"))).toBe(
    "../ccc-daemon.service",
  );
  expect((await f.doctor()).verdict).toBe("PASS");
}, 20_000);

test("doctor passes the GPU path and rejects CPU-only isolation", async () => {
  const f = await fixture("enabled", "active");
  await f.enableEdge();
  expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
  expect((await f.doctor()).detail).toContain("GPU-only indexing");
  const unit = join(f.home, ".config/systemd/user/ccc-daemon.service");
  await writeFile(
    unit,
    (await readFile(unit, "utf8")) + '\nEnvironment="CUDA_VISIBLE_DEVICES="',
  );
  expect((await f.doctor()).verdict).toBe("FAIL");
}, 20_000);

test.each(["CCC_GPU_BATCH_SIZE", "COCOINDEX_RUN_GPU_IN_SUBPROCESS"])(
  "doctor rejects an installed unit missing %s",
  async (key) => {
    const f = await fixture("enabled", "active");
    await f.enableEdge();
    expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
    const unit = join(f.home, ".config/systemd/user/ccc-daemon.service");
    const lines = (await readFile(unit, "utf8")).split("\n");
    await writeFile(
      unit,
      lines
        .filter((line) => !line.startsWith(`Environment="${key}=`))
        .join("\n"),
    );
    expect((await f.doctor()).verdict).toBe("FAIL");
  },
);

test.each(["disabled", "alias", "enabled-runtime", "masked"])(
  "doctor rejects %s even while active, names deploy repair",
  async (enabled) => {
    const f = await fixture(enabled, "active");
    const finding = await f.doctor();
    expect(finding.verdict).toBe("FAIL");
    expect(finding.fix).toBe("mise run link:dots");
  },
  20_000,
);

test("doctor rejects a missing default.target edge and reports a preserved stop", async () => {
  const f = await fixture("enabled", "active");
  await f.enableEdge();
  expect((await f.doctor()).verdict).toBe("FAIL");
  expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
  f.state.active = "inactive";
  expect((await f.doctor()).verdict).toBe("WARN");
  expect((await f.doctor()).detail).toContain("Deploy preserves stops");
}, 20_000);

test("macOS, check mode and hosts without systemd skip without writes or commands", async () => {
  for (const variant of [
    { os: "mac", mode: "safe", available: true },
    { os: "linux", mode: "check", available: true },
    { os: "linux", mode: "safe", available: false },
  ]) {
    const f = await fixture();
    expect(
      refusal(await deploy({ ...f.ctx, ...variant }, f.run, variant.available)),
    ).toBeUndefined();
    expect(f.calls).toStrictEqual([]);
    expect(await f.exists(join(f.home, ".config"))).toBe(false);
  }
});

test.each(["daemon-reload", "enable"])(
  "deploy fails closed on %s failure",
  async (verb) => {
    const f = await fixture();
    const run = (args: string[]) =>
      args[0] === verb
        ? Promise.resolve({ code: 9, out: "fixture failure" })
        : f.run(args);
    const error = refusal(await deploy(f.ctx, run, true));
    expect(error?.message).toContain("mise run link:dots");
  },
  20_000,
);

// Inactivity has no reliable provenance in systemd: preserve all inactive/failed
// units, including first installation, rather than guessing whether stop was explicit.
test.each(["inactive", "failed", "activating", "deactivating"])(
  "deploy preserves %s across repeated deployments",
  async (active) => {
    const f = await fixture("enabled", active);
    expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
    expect(refusal(await deploy(f.ctx, f.run, true))).toBeUndefined();
    expect(f.state.active).toBe(active);
    expect(f.calls.join("\n")).not.toMatch(/\b(start|stop|restart)\b/u);
  },
);
