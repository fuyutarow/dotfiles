import type { Target } from "#src/targets/index.ts";
import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { jsonOf } from "@dotfiles/shared/src/zod.ts";
import { plan } from "#src/engine.ts";
import { createLivenessSnapshot } from "#src/liveness/facts.ts";
import { Plan, ReceiptV2 } from "#src/model.ts";
import { registry } from "#src/targets/index.ts";
import { cliEnv } from "#tests/fixtures/cli-env.ts";
import { procFixture } from "#tests/fixtures/procs.ts";
import { World } from "#tests/jj/fixture.ts";

const script = resolve(import.meta.dir, "fixtures/cli-fixture.ts");
function invoke(
  w: World,
  env: Awaited<ReturnType<typeof cliEnv>>,
  args: string[],
) {
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: w.root,
    env: {
      ...env,
      RECLAIM_UNIT_PROC_ROOT: join(w.root, "proc"),
      JJ_CONFIG: w.env.JJ_CONFIG,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: w.env.GIT_CONFIG_GLOBAL,
    },
    timeout: 30_000,
  });
  return {
    exit: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}
function validPlan(result: ReturnType<typeof invoke>): Plan {
  expect(result.exit, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  const parsed = jsonOf(Plan).safeParse(result.stdout);
  if (parsed.success) return parsed.data;
  return expect.unreachable(parsed.error.message);
}

test("tmp HOME CLI plans every target and blind run includes bounded rip expiry; v2 receipts persist", async () => {
  const w = new World();
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    w.dispose();
  });
  const env = await cliEnv(w.root, { repoRoots: [w.repo] });
  procFixture(w.root, "sshd");
  const cache = join(env.HOME, ".cache/pip");
  const build = join(env.HOME, "project/node_modules");
  const retained = join(env.HOME, ".cache/research-output");
  const grave = join(env.RIP_GRAVEYARD, "owner-only");
  for (const dir of [cache, build, retained, grave]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "data"), "fixture");
  }

  const preview = validPlan(invoke(w, env, ["plan", "--json"]));
  expect(preview.schema).toBe("reclaim.plan/1");
  expect(preview.targets.map((t) => [t.name, t.tier])).toStrictEqual(
    registry.map((t) => [t.name, t.tier]),
  );
  expect(preview.targets.map((t) => t.name)).toStrictEqual([
    "tmpfs",
    "clean",
    "rip-expire",
    "vhdx",
  ]);
  const ripExpiry = preview.targets.find((t) => t.name === "rip-expire");
  assert.ok(ripExpiry !== undefined);
  expect(ripExpiry.tier).toBe("blind");
  expect(
    ripExpiry.candidates.every((candidate) => candidate.verdict !== "RECLAIM"),
  ).toBe(true);
  expect(existsSync(join(env.RECLAIM_STATE_DIR, "log.jsonl"))).toBe(false);
  expect([cache, build].every((path) => existsSync(path))).toBe(true);

  const result = invoke(w, env, ["run", "--tier", "blind", "--yes", "--json"]);
  expect(result.exit, `blind run: ${result.stderr}\n${result.stdout}`).toBe(0);
  const executed = validPlan(result);
  expect(executed.targets.map((t) => t.name)).toStrictEqual([
    "tmpfs",
    "clean",
    "rip-expire",
  ]);
  for (const removed of [cache])
    expect(
      existsSync(removed),
      `not removed: ${removed}\n${JSON.stringify(executed.targets.flatMap((t) => t.candidates))}`,
    ).toBe(false);
  for (const kept of [w.repo, retained, grave, build])
    expect(existsSync(kept)).toBe(true);

  const lines = readFileSync(join(env.RECLAIM_STATE_DIR, "log.jsonl"), "utf8")
    .trim()
    .split("\n");
  expect(lines).toHaveLength(3);
  const receipts = lines.flatMap((line) => {
    const parsed = jsonOf(ReceiptV2).safeParse(line);
    return parsed.success ? [parsed.data] : [];
  });
  expect(receipts).toHaveLength(lines.length);
  expect(receipts.map((r) => r.target)).toStrictEqual(
    executed.targets.map((t) => t.name),
  );
  expect(
    receipts
      .flatMap((r) => r.actions)
      .every((a) => a.verdict_at_act === "RECLAIM" && a.ok),
  ).toBe(true);
  expect(existsSync(join(env.RECLAIM_STATE_DIR, "lock"))).toBe(false);
}, 120_000);

test("one plan shares one process scan between targets", async () => {
  const w = new World();
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    w.dispose();
  });
  const procs = procFixture(w.root, "sshd", ["cwd", "fd"]);
  const context = w.context("plan", { ignore_unreadable_procs: ["sshd"] });
  let snapshots = 0;
  const reader = (name: string): Target => ({
    name,
    tier: "blind",
    available: () => ({ available: true, skip_reason: null }),
    plan: (ctx) => {
      ctx.liveness?.openPaths(w.root);
      return [];
    },
    act: () => ({ ok: true, bytes_freed: 0, error: null }),
  });
  const result = await plan([reader("first"), reader("second")], {
    context,
    headroom: { drives: [] },
    captureLiveness: (config) => {
      snapshots++;
      return createLivenessSnapshot(config, { procs });
    },
  });
  expect(result.exit, result.error ?? "plan failed").toBe(0);
  expect([snapshots, procs.scans()]).toStrictEqual([1, 1]);
}, 60_000);
