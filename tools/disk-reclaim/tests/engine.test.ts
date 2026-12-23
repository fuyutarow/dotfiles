import assert from "node:assert/strict";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { tryAcquire } from "@dotfiles/shared/src/dir-lock.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import {
  loadConfig,
  plan,
  regenerableIgnoreEntries,
  run,
  type EngineOptions,
} from "#src/engine.ts";
import { Plan, ReceiptV2 } from "#src/model.ts";
import { readReceipts } from "#src/receipt.ts";
import { createSystemTarget } from "#src/targets/system.ts";
import { createWorkspacesTarget } from "#src/targets/workspaces.ts";
import { createHostTarget } from "#src/targets/host.ts";
import { candidate, fakeTarget } from "#tests/fixtures/fake-target.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";

const dirs: string[] = [];
const noop = (): void => {};
function fixtureConfig() {
  const { config } = loadConfig();
  assert.ok(config !== null);
  return config;
}
test("disk-reclaim cache names come from the .gitignore source block", () => {
  const loaded = loadConfig();
  expect(loaded.config?.regenerable_ignored).toStrictEqual([
    "target",
    "node_modules",
    ".venv",
    "build",
    "dist",
    "__pycache__",
    ".rumdl_cache",
    ".ruff_cache",
    ".pytest_cache",
    ".mypy_cache",
    ".julia/compiled",
  ]);
  expect(
    regenerableIgnoreEntries(
      "# BEGIN regenerable-ignored\nnot-a-pattern\n# END regenerable-ignored",
    ),
  ).toBeNull();
});

function options(
  extra: Partial<EngineOptions> = {},
): EngineOptions & { state: string } {
  const state = tempRoot("reclaim-engine-");
  const procDir = join(state, "proc");
  mkdirSync(procDir);
  dirs.push(state);
  const loaded = loadConfig();
  expect(loaded.config).not.toBeNull();
  assert.ok(loaded.config !== null);
  return {
    context: {
      mode: "plan",
      explicit: false,
      config: loaded.config,
      procDir,
      scanCacheDir: join(state, "cache"),
      log: () => {},
    },
    headroom: { drives: [] },
    state,
    yes: true,
    ...extra,
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

test("bounded runs resume after the interrupted candidate and recheck later candidates", async () => {
  let expire = noop;
  const opts = options({
    scheduleDeadline: (callback) => {
      expire = callback;
      return noop;
    },
  });
  const { target, acted } = fakeTarget({
    candidates: ["heavy", "held", "tail"].map((id) =>
      Object.assign(candidate(id), { path: null }),
    ),
  });
  target.resumeCandidates = true;
  const checked: string[] = [];
  target.recheck = (item) => {
    checked.push(item.id);
    if (item.id === "heavy") expire();
    return item.id === "held" ? { ...item, verdict: "KEEP" } : item;
  };
  expect((await run([target], opts)).exit).toBe(1);
  expect(checked).toStrictEqual(["heavy"]);
  expect(acted).toStrictEqual([]);
  expect(
    jsonOf(z.object({ after: z.string() })).safeParse(
      readFileSync(join(opts.state, "candidate-cursor-fake.json"), "utf8"),
    ),
  ).toStrictEqual({ success: true, data: { after: "heavy" } });
  checked.length = 0;
  expect((await run([target], opts)).exit).toBe(1);
  expect(checked).toStrictEqual(["held", "tail", "heavy"]);
  expect(acted).toStrictEqual(["tail"]);
});

test.each([
  "locked plan",
  "target plan",
  "candidate recheck",
  "action",
  "action complete",
  "finish",
])(
  "run records and releases its lock when the deadline expires during %s",
  async (phase) => {
    let expire = noop;
    let cancelled = false;
    let calls = 0;
    let clockMs = 0;
    const opts = options({
      env: { RECLAIM_RUN_BUDGET_S: "1" },
      measureFree: () => 1000,
      scheduleDeadline: (callback, ms) => {
        expect(ms).toBe(1000);
        expire = () => {
          clockMs += ms;
          callback();
        };
        return () => {
          cancelled = true;
        };
      },
    });
    opts.context.log = (line) => {
      if (phase === "action" && line.startsWith("fake: item ")) expire();
    };
    const { target } = fakeTarget({
      candidates: [{ ...candidate("item"), path: null }],
    });
    const expireDuring = async (
      signal: AbortSignal | undefined,
    ): Promise<void> => {
      assert.ok(signal !== undefined);
      const aborted = new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      queueMicrotask(expire);
      await aborted;
      expect(signal.aborted).toBe(true);
    };
    target.plan = async (ctx) => {
      calls += 1;
      if (
        (phase === "locked plan" && calls === 2) ||
        (phase === "target plan" && calls === 3)
      ) {
        await expireDuring(ctx.signal);
      }
      return [{ ...candidate("item"), path: null }];
    };
    target.recheck = async (item, ctx) => {
      if (phase === "candidate recheck") {
        await expireDuring(ctx.signal);
      }
      return item;
    };
    target.act = async (_item, ctx) => {
      if (phase === "action complete") {
        await expireDuring(ctx.signal);
      }
      return { ok: true, bytes_freed: 100, error: null };
    };
    target.finish = async (ctx) => {
      if (phase === "finish") {
        await expireDuring(ctx.signal);
      }
    };
    const result = await run([target], opts);
    expect(result.exit).toBe(1);
    expect(result.error).toBe(`deadline: ${phase}`);
    expect(cancelled).toBe(true);
    expect(clockMs).toBe(1000);
    const lines = readFileSync(join(opts.state, "log.jsonl"), "utf8")
      .trim()
      .split("\n");
    const deadlineReceipt = jsonOf(
      z.object({ outcome: z.string(), phase: z.string() }),
    ).safeParse(lines.at(-1) ?? "");
    expect(deadlineReceipt.success && deadlineReceipt.data).toMatchObject({
      outcome: "deadline",
      phase,
    });
    const second = await run(
      [
        fakeTarget({ candidates: [{ ...candidate("second"), path: null }] })
          .target,
      ],
      { ...opts, scheduleDeadline: () => noop },
    );
    expect(second.exit).toBe(0);
  },
);

test("run rejects an invalid budget before taking the lock", async () => {
  for (const value of ["0", "-1", "1.5", "", "abc"]) {
    const opts = options({ env: { RECLAIM_RUN_BUDGET_S: value } });
    const result = await run([fakeTarget().target], opts);
    expect(result.exit).toBe(2);
    expect(result.error).toContain("RECLAIM_RUN_BUDGET_S");
    expect(existsSync(join(opts.state, "lock"))).toBe(false);
  }
});

test("run uses the default budget and combines the caller signal", async () => {
  const caller = new AbortController();
  let scheduledMs = 0;
  const opts = options({
    env: {},
    measureFree: () => 1000,
    scheduleDeadline: (_callback, ms) => {
      scheduledMs = ms;
      return noop;
    },
  });
  opts.context.signal = caller.signal;
  const { target } = fakeTarget();
  let plans = 0;
  target.plan = (ctx) => {
    plans += 1;
    if (plans === 2) caller.abort();
    expect(plans === 2 ? ctx.signal?.aborted : true).toBe(true);
    return [];
  };
  const result = await run([target], opts);
  expect(scheduledMs).toBe(1_800_000);
  expect(result.error).toContain("cancelled");
  const second = await run(
    [
      fakeTarget({ candidates: [{ ...candidate("second"), path: null }] })
        .target,
    ],
    {
      ...opts,
      context: { ...opts.context, signal: new AbortController().signal },
    },
  );
  expect(second.exit).toBe(0);
});

test("plan is read-only, validates reclaim.plan/1, and ASK/KEEP do not fail", async () => {
  const { target, acted } = fakeTarget();
  const opts = options();
  const result = await plan([target], opts);
  expect(result.exit).toBe(0);
  expect(Plan.safeParse(result.plan).success).toBe(true);
  expect(result.plan?.targets[0]?.totals).toStrictEqual({
    reclaim: 1,
    ask: 1,
    keep: 1,
  });
  expect(acted).toStrictEqual([]);
  expect(existsSync(join(opts.state, "lock"))).toBe(false);
  expect(existsSync(join(opts.state, "log.jsonl"))).toBe(false);
});
test("concurrent scans preserve serial target results and refusals do not block peers", async () => {
  const first = fakeTarget({
    name: "first",
    candidates: [candidate("refused", "ASK")],
  });
  const second = fakeTarget({ name: "second" });
  const serialFirst = await plan([first.target], options());
  const serialSecond = await plan([second.target], options());
  const parallel = await plan([first.target, second.target], options());
  expect(parallel.plan?.targets).toStrictEqual([
    ...(serialFirst.plan?.targets ?? []),
    ...(serialSecond.plan?.targets ?? []),
  ]);
  expect(first.acted).toStrictEqual([]);
  expect(second.acted).toStrictEqual([]);

  const result = await run([first.target, second.target], options());
  expect(result.exit).toBe(0);
  expect(first.acted).toStrictEqual([]);
  expect(second.acted).toStrictEqual(["delete"]);
});
test("invalid target plans are recorded per target and do not block healthy targets", async () => {
  const broken = fakeTarget({ name: "broken" });
  const duplicate = candidate("duplicate");
  broken.target.plan = () => [duplicate, structuredClone(duplicate)];
  const healthy = fakeTarget({ name: "healthy" });
  const result = await run([broken.target, healthy.target], options());
  expect(result.exit).toBe(1);
  expect(result.plan?.targets.map((row) => row.name)).toStrictEqual([
    "broken",
    "healthy",
  ]);
  expect(result.plan?.targets[0]).toMatchObject({
    exit: 1,
    available: false,
    skip_reason: "duplicate candidate id",
  });
  expect(healthy.acted).toStrictEqual(["delete"]);
});
test("jj listing and refused SSH probes skip only their targets and name failures", async () => {
  const progress: { name: string; done: boolean }[] = [];
  const opts = options();
  opts.context.reportProgress = (
    name,
    _root,
    _entries,
    _bytes,
    done = false,
  ) => {
    progress.push({ name, done });
  };
  const workspaces = createWorkspacesTarget({
    discover: () => ({ stores: ["/tmp/broken-store"], workspaces: [] }),
    list: (store) => ({
      store,
      listed: null,
      error: "Object 7fcec09b of type commit not found",
    }),
  });
  const host = createHostTarget({
    runner: () =>
      Promise.resolve({
        code: 255,
        out: "",
        err: "ssh: connect to host r99 port 22: Connection refused",
        timedOut: false,
      }),
  });
  const healthy = fakeTarget({ name: "healthy" });
  const result = await run([workspaces, host, healthy.target], opts);
  expect(result.exit).toBe(1);
  expect(result.plan?.targets.map((row) => row.name)).toStrictEqual([
    "workspaces",
    "host",
    "healthy",
  ]);
  expect(result.plan?.targets[0]?.exit).toBe(1);
  expect(result.plan?.targets[0]?.skip_reason).toContain("/tmp/broken-store");
  expect(result.plan?.targets[1]?.exit).toBe(1);
  expect(result.plan?.targets[1]?.available).toBe(false);
  expect(result.plan?.targets[1]?.skip_reason).toContain("Connection refused");
  expect(healthy.acted).toStrictEqual(["delete"]);
  expect(progress.filter((row) => row.done).map((row) => row.name)).toContain(
    "workspaces",
  );
});
test("plan reports progress while a slow target is discovering candidates", async () => {
  const { target } = fakeTarget();
  const lines: string[] = [];
  target.plan = async () => {
    await Bun.sleep(2200);
    return [candidate("found")];
  };
  const opts = options({
    context: {
      mode: "plan",
      explicit: false,
      config: fixtureConfig(),
      progressTty: false,
      reportProgress: (name, root) => {
        lines.push(`[reclaim] ${name}: scanning ${root}`);
      },
      log: () => {},
    },
  });
  const result = await plan([target], opts);
  expect(result.exit).toBe(0);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  expect(lines[0]).toContain("scanning fake");
});
test("plan reports overlapping owners as ASK and emits a valid JSON plan", async () => {
  const left = candidate("shared");
  const right = candidate("shared/child");
  const first = fakeTarget({ name: "first", candidates: [left] });
  const second = fakeTarget({ name: "second", candidates: [right] });
  const result = await plan([first.target, second.target], options());
  expect(result.exit).toBe(0);
  expect(Plan.safeParse(result.plan).success).toBe(true);
  expect(result.plan?.targets.flatMap((row) => row.candidates)).toMatchObject([
    { verdict: "ASK", reason: "ownership conflict: first, second" },
    { verdict: "ASK", reason: "ownership conflict: first, second" },
  ]);
  expect(result.plan?.targets.map((row) => row.totals.ask)).toStrictEqual([
    1, 1,
  ]);
  const runFirst = fakeTarget({
    name: "first",
    candidates: [candidate("shared")],
  });
  const runSecond = fakeTarget({
    name: "second",
    candidates: [candidate("shared/child")],
  });
  const acted = await run([runFirst.target, runSecond.target], options());
  expect(acted.exit).toBe(0);
  expect(runFirst.acted).toStrictEqual([]);
  expect(runSecond.acted).toStrictEqual([]);
});
test("run acts only on RECLAIM, records before/after free space, and writes v2 with action results", async () => {
  const { target, acted } = fakeTarget();
  const opts = options({ underPressure: true });
  const originalPlan = target.plan;
  target.plan = (ctx) => {
    expect(ctx.headroom).toStrictEqual(opts.headroom);
    expect(ctx.underPressure).toBe(true);
    return originalPlan(ctx);
  };
  const result = await run([target], opts);
  expect(result.exit).toBe(0);
  expect(acted).toStrictEqual(["delete"]);
  expect(Plan.safeParse(result.plan).success).toBe(true);
  expect(result.plan?.totals.freed_bytes).toBe(100);
  const receipt = readReceipts(10, opts.state).receipts[0];
  expect(ReceiptV2.safeParse(receipt).success).toBe(true);
  const parsed = ReceiptV2.safeParse(receipt);
  if (!parsed.success) return;
  expect(Number.isFinite(parsed.data.free_before)).toBe(true);
  expect(Number.isFinite(parsed.data.free_after)).toBe(true);
  expect(parsed.data.headroom).toStrictEqual(opts.headroom);
  expect(parsed.data.under_pressure).toBe(true);
  expect(parsed.data.command).toContain("--under-pressure");
  expect(parsed.data.actions[0]).toMatchObject({
    verdict_at_act: "RECLAIM",
    ok: true,
    bytes_freed: 100,
  });
  expect(existsSync(join(opts.state, "lock"))).toBe(false);
});
test("under-lock recheck flips RECLAIM to KEEP", async () => {
  const { target, acted } = fakeTarget({ flip: true });
  const opts = options();
  const original = target.plan;
  target.plan = (ctx) => {
    expect(
      ctx.mode === "run" ? existsSync(join(opts.state, "lock")) : true,
    ).toBe(true);
    return original(ctx);
  };
  const result = await run([target], opts);
  expect(result.exit).toBe(0);
  expect(acted).toStrictEqual([]);
  expect(result.plan?.targets[0]?.candidates[0]?.verdict).toBe("KEEP");
});
test("blind targets continue after a candidate failure and still run later targets", async () => {
  const first = fakeTarget({
    candidates: [candidate("a"), candidate("b")],
    failIds: ["a"],
  });
  const second = fakeTarget({ name: "next" });
  const result = await run([first.target, second.target], options());
  expect(result.exit).toBe(1);
  expect(first.acted).toStrictEqual(["a", "b"]);
  expect(second.acted).toStrictEqual(["delete"]);
});
test("stopOnError restores stop-after-first-failure behavior", async () => {
  const fake = fakeTarget({
    candidates: [candidate("a"), candidate("b")],
    failIds: ["a"],
  });
  expect((await run([fake.target], options({ stopOnError: true }))).exit).toBe(
    1,
  );
  expect(fake.acted).toStrictEqual(["a"]);
});
test("non-blind targets retain stop-after-first-failure behavior", async () => {
  const fake = fakeTarget({
    tier: "owner",
    candidates: [candidate("a"), candidate("b")],
    failIds: ["a"],
  });
  expect((await run([fake.target], options())).exit).toBe(1);
  expect(fake.acted).toStrictEqual(["a"]);
});
test("run requires yes and refuses plan-only/unnamed irreversible targets", async () => {
  expect((await run([fakeTarget().target], options({ yes: false }))).exit).toBe(
    2,
  );
  expect(
    (await run([fakeTarget({ tier: "plan-only" }).target], options())).exit,
  ).toBe(2);
  expect(
    (await run([fakeTarget({ tier: "irreversible" }).target], options())).exit,
  ).toBe(2);
});
test("explicit unavailable precondition exits 4; implicit selection skips successfully", async () => {
  const { target } = fakeTarget({ available: false });
  expect((await run([target], options({ explicit: ["fake"] }))).exit).toBe(4);
  expect((await run([target], options())).exit).toBe(0);
});
test("system precondition skips successfully for tier selection and exits 4 when named", async () => {
  for (const systemOptions of [
    { wsl: true, sudo: false },
    { wsl: false, sudo: true },
  ]) {
    const logs: string[] = [];
    const target = createSystemTarget({
      ...systemOptions,
      rootUnitSudo: false,
      fstrimUnitInstalled: false,
      run: () => ({ code: 1, out: "", err: "fixture denies system commands" }),
    });
    const implicit = await run(
      [target],
      options({
        context: {
          mode: "plan",
          explicit: false,
          config: fixtureConfig(),
          log: (line) => {
            logs.push(line);
          },
        },
      }),
    );
    expect(implicit.exit).toBe(0);
    expect(logs.some((line) => line.startsWith("SKIP system:"))).toBe(true);

    logs.length = 0;
    const named = await run(
      [target],
      options({
        explicit: ["system"],
        context: {
          mode: "plan",
          explicit: false,
          config: fixtureConfig(),
          log: (line) => {
            logs.push(line);
          },
        },
      }),
    );
    expect(named.exit).toBe(4);
    expect(logs.some((line) => line.startsWith("SKIP system:"))).toBe(true);
  }
});
test("busy lock waits briefly, returns 3 and never acts", async () => {
  const opts = options();
  const fake = fakeTarget();
  const held = tryAcquire(join(opts.state, "lock"), {
    pid: process.pid,
    host: hostname(),
    what: "other",
    since: "now",
  });
  const old = process.env["RECLAIM_LOCK_WAIT_S"];
  process.env["RECLAIM_LOCK_WAIT_S"] = "0.01";
  const result = await run([fake.target], opts);
  if (old === undefined) delete process.env["RECLAIM_LOCK_WAIT_S"];
  else process.env["RECLAIM_LOCK_WAIT_S"] = old;
  if (held.ok) held.release();
  expect(result.exit).toBe(3);
  expect(result.error).toContain("held by other");
  expect(fake.acted).toStrictEqual([]);
});
test("unknown check cannot masquerade as RECLAIM", async () => {
  const bad = candidate("x");
  const check = bad.checks[0];
  assert.ok(check !== undefined);
  check.ok = null;
  expect(
    (await plan([fakeTarget({ candidates: [bad] }).target], options())).exit,
  ).toBe(1);
});

function missingCandidates(): ReturnType<typeof candidate>[] {
  readFileSync("/no/such/reclaim-recheck-fixture");
  return [];
}

test("recheck ASK is not acted on, and failed rechecks fail closed", async () => {
  const fake = fakeTarget();
  const original = fake.target.plan;
  fake.target.plan = (ctx) =>
    ctx.mode === "run" ? [candidate("delete", "ASK")] : original(ctx);
  const result = await run([fake.target], options());
  expect(result.exit).toBe(0);
  expect(fake.acted).toStrictEqual([]);
  expect(result.plan?.targets[0]?.candidates[0]?.verdict).toBe("ASK");
  fake.target.plan = (ctx) =>
    ctx.mode === "run" ? missingCandidates() : original(ctx);
  expect(
    (await run([fake.target], options())).plan?.targets[0]?.candidates[0]
      ?.reason,
  ).toContain("ENOENT");
  expect(fake.acted).toStrictEqual([]);
});
test("a thrown action is a partial failure with a receipt and releases the lock", async () => {
  const fake = fakeTarget();
  const opts = options();
  fake.target.act = () => {
    readFileSync("/no/such/reclaim-action-fixture");
    return { ok: true, bytes_freed: 0, error: null };
  };
  const result = await run([fake.target], opts);
  expect(result.exit).toBe(1);
  expect(existsSync(join(opts.state, "lock"))).toBe(false);
  const receipt = ReceiptV2.safeParse(readReceipts(1, opts.state).receipts[0]);
  expect(receipt.success).toBe(true);
  expect(receipt.success ? receipt.data.actions[0]?.error : "ENOENT").toContain(
    "ENOENT",
  );
});
