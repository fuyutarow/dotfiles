import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import assert from "node:assert/strict";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import {
  AGX_WORKER_ENV,
  AGX_WORKER_VALUE,
} from "@dotfiles/shared/src/worker-env.ts";
import { Plan, ReceiptV1 } from "#src/model.ts";
import { readReceipts, stateDir, writeReceipt } from "#src/receipt.ts";
import { loadConfig } from "#src/engine.ts";
import { cliEnv } from "#tests/fixtures/cli-env.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";
import { realTmpdir } from "#tests/fixtures/temp.ts";

const script = join(REPO_ROOT, "tools/disk-reclaim/src/reclaim.ts");
// CLI cases may spawn several children; retain a bounded case budget above startup jitter.
setDefaultTimeout(30_000);
const dirs: string[] = [];
function fixture() {
  const dir = tempRoot("reclaim-cli-");
  dirs.push(dir);
  return dir;
}
async function invoke(
  args: string[],
  state = fixture(),
  env: Record<string, string> = {},
) {
  const isolated: Record<string, string> = {
    ...(await cliEnv(fixture())),
    RECLAIM_STATE_DIR: state,
  };
  delete isolated[AGX_WORKER_ENV];
  const childEnv = { ...isolated, ...env };
  const r = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: realTmpdir,
    env: childEnv,
    timeout: 10_000,
  });
  return {
    exit: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
test("default plan and explicit plan emit one valid JSON document from any cwd", async () => {
  for (const args of [["--json"], ["plan", "--all", "--json"]]) {
    const r = await invoke(args);
    expect(r.exit).toBe(0);
    expect(jsonOf(Plan).safeParse(r.stdout).success).toBe(true);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
  }
});
test("--no-progress suppresses plan progress on stderr", async () => {
  const r = await invoke(["plan", "--all", "--json", "--no-progress"]);
  expect(r.exit).toBe(0);
  expect(r.stderr).not.toContain("[reclaim]");
});
test("registry exposes every production target with its contract tier", async () => {
  const r = await invoke(["targets", "--json"]);
  expect(r.exit).toBe(0);
  const parsed = jsonOf(
    z.array(z.object({ name: z.string(), tier: z.string() })),
  ).safeParse(r.stdout);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const rows = parsed.data;
  expect(rows.map(({ name, tier }) => [name, tier])).toStrictEqual([
    ["tmpfs", "blind"],
    ["clean", "blind"],
    ["rip-expire", "blind"],
    ["vhdx", "plan-only"],
  ]);
});
test("every registered target survives plan and run smoke checks in a fixture HOME", async () => {
  for (const name of ["tmpfs", "clean", "rip-expire", "vhdx"]) {
    const planned = await invoke(["plan", name, "--json"]);
    expect(planned.exit, `${name} plan: ${planned.stderr}`).toBe(0);
    expect(jsonOf(Plan).safeParse(planned.stdout).success).toBe(true);
    const ran = await invoke(["run", name, "--yes", "--json"]);
    expect(ran.stderr, `${name} run: ${ran.stderr}`).not.toContain(
      "finally is not a function",
    );
    const planOnly = name === "vhdx";
    expect(ran.exit === 2, `${name} run: ${ran.stderr}`).toBe(planOnly);
    expect(planOnly ? ran.stderr : "plan-only").toContain("plan-only");
  }
}, 120_000);
test("usage failures exit 2, help exits 0", async () => {
  for (const args of [
    ["run"],
    ["run", "--tier", "blind"],
    ["plan", "missing"],
    ["--tier", "bad"],
    ["--unknown"],
    ["targets", "--yes"],
    ["plan", "--continue-on-error"],
    ["receipts", "--path", "/tmp"],
    ["headroom", "extra"],
    ["receipts", "--last", "-1"],
  ])
    expect((await invoke(args)).exit).toBe(2);
  expect((await invoke(["--help"])).exit).toBe(0);
  expect(
    (
      await invoke([
        "run",
        "--tier",
        "blind",
        "--yes",
        "--stop-on-error",
        "--json",
      ])
    ).exit,
  ).toBe(0);
}, 60_000);
test("receipts accepts v1; refuses future schema; last zero is empty", async () => {
  const state = fixture();
  writeReceipt(
    {
      schema: 2,
      name: "t",
      target: "t",
      // A tier no target has any more: history must stay readable.
      tier: "owner",
      actions: [],
      command: ["true"],
      host: "fixture",
      pid: 1,
      started: "2026-10-11T00:00:00Z",
      ended: "2026-10-11T00:00:01Z",
      exit: 0,
      free_before: 1,
      free_after: 1,
      output: null,
    },
    state,
  );
  const first = readReceipts(1, state).receipts[0];
  assert.ok(first !== undefined);
  const legacy = ReceiptV1.safeParse(first);
  expect(legacy.success).toBe(true);
  if (legacy.success) writeReceipt(legacy.data, state);
  expect(readReceipts(1, state).receipts[0]).not.toHaveProperty("schema");
  expect(
    (await invoke(["receipts", "--last", "1", "--json"], state)).exit,
  ).toBe(0);
  expect(readReceipts(0, state).receipts).toStrictEqual([]);
  writeFileSync(
    join(state, "log.jsonl"),
    JSON.stringify({ ...first, schema: 99 }),
  );
  expect(readReceipts(10, state).errors).toHaveLength(1);
});
test("state directory precedence and config declarations", () => {
  expect(
    stateDir({ RECLAIM_STATE_DIR: "/tmp/state", XDG_STATE_HOME: "/tmp/xdg" }),
  ).toBe("/tmp/state");
  expect(stateDir({ RECLAIM_STATE_DIR: "", XDG_STATE_HOME: "/tmp/xdg" })).toBe(
    "/tmp/xdg/reclaim",
  );
  const config = loadConfig().config;
  expect(config?.ignore_unreadable_procs).toStrictEqual(["sshd"]);
});
test("engine loader accepts the real collection policy and remains strict", () => {
  const loaded = loadConfig();
  expect(loaded.error).toBeNull();
  expect(
    loaded.config?.collection_policy?.class_rules.ownerless_cache,
  ).toStrictEqual({
    default_owner: "dotfiles",
    ttl_days: 14,
  });

  const path = join(fixture(), "unknown-top-level.toml");
  writeFileSync(
    path,
    `repo_roots = []\nrepos = []\nunknown_top_level = true\n`,
  );
  const rejected = loadConfig(path);
  expect(rejected.config).toBeNull();
  expect(rejected.error).toContain("unknown_top_level");
});
test("minimal reclaim config defaults unreadable process exceptions to sshd", () => {
  const path = join(fixture(), "minimal.toml");
  writeFileSync(path, `repo_roots = []\nrepos = []\n`);
  expect(loadConfig(path).config?.ignore_unreadable_procs).toStrictEqual([
    "sshd",
  ]);
});
test("worker mutating commands refuse non-tmp HOME and state before touching anything", async () => {
  const root = fixture();
  const candidate = join(root, "candidate");
  mkdirSync(candidate);
  writeFileSync(join(candidate, "data"), "fixture");
  // Not below the checkout: `mise run check -- <revision>` puts that below /tmp.
  const nonTmpHome = "/var/empty/worker-guard-test-home";
  const testConfig = await cliEnv(root);
  const workerEnv = {
    ...testConfig,
    [AGX_WORKER_ENV]: AGX_WORKER_VALUE,
    HOME: nonTmpHome,
    RECLAIM_STATE_DIR: join(
      nonTmpHome,
      ".local/state/disk-reclaim-worker-guard-test",
    ),
  };

  const result = await invoke(
    ["run", "clean", "--yes"],
    join(root, "state"),
    workerEnv,
  );
  expect(result.exit).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("agx worker guard");
  expect(result.stderr).toContain("owner's own shell");
  expect(result.stderr).toContain("set HOME to a tmp dir for tests");
  expect(existsSync(candidate)).toBe(true);
  expect(existsSync(join(root, "state", "lock"))).toBe(false);
});
test("worker with tmp HOME reaches run actions", async () => {
  const root = fixture();
  const worker = {
    ...(await cliEnv(root)),
    [AGX_WORKER_ENV]: AGX_WORKER_VALUE,
  };
  const run = await invoke(
    ["run", "clean", "--yes"],
    join(root, "state"),
    worker,
  );
  expect(run.exit).toBe(0);
  expect(run.stderr).not.toContain("agx worker guard");
});
test("worker read-only commands stay isolated under a tmp HOME", async () => {
  const root = fixture();
  const workerEnv = {
    ...(await cliEnv(root)),
    [AGX_WORKER_ENV]: AGX_WORKER_VALUE,
    HOME: root,
    RECLAIM_STATE_DIR: join(root, "readonly-state"),
  };
  for (const args of [
    ["plan", "--json"],
    ["targets", "--json"],
    ["receipts", "--json"],
  ]) {
    expect((await invoke(args, join(root, "state"), workerEnv)).exit).toBe(0);
  }
});
test("malformed config fails closed", () => {
  const path = join(fixture(), "bad.toml");
  writeFileSync(path, "graveyard_min_age_hours = 'bad'");
  expect(loadConfig(path).config).toBeNull();
});

test("concurrent plan and run refuse a held scan and a killed holder releases it", async () => {
  const root = fixture();
  const env = await cliEnv(root);
  const holder = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "fixtures/holding-plan.ts")],
    {
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = holder.stdout.getReader();
  {
    await using _holder = {
      async [Symbol.asyncDispose]() {
        holder.kill("SIGKILL");
        await holder.exited;
        reader.releaseLock();
      },
    };
    const first = await Promise.race([reader.read(), Bun.sleep(10_000)]);
    expect(first).toBeDefined();
    expect(new TextDecoder().decode(first?.value)).toContain("scanning");
    for (const args of [
      ["plan", "clean", "--json"],
      ["run", "clean", "--yes", "--json"],
    ]) {
      const result = await invoke(args, env.RECLAIM_STATE_DIR, env);
      expect(result.exit).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `plan already running (pid ${holder.pid})`,
      );
    }
  }
  const next = await invoke(
    ["plan", "clean", "--json"],
    env.RECLAIM_STATE_DIR,
    env,
  );
  expect(next.exit).toBe(0);
  expect(jsonOf(Plan).safeParse(next.stdout).success).toBe(true);
}, 30_000);
