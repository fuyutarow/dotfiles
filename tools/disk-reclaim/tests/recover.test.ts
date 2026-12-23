import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { tryAcquire } from "@dotfiles/shared/src/dir-lock.ts";
import { run } from "#src/engine.ts";
import { hasForegroundWaiter } from "#src/receipt.ts";
import { recoverExit, recoverGraveyard } from "#src/recover.ts";
import { removeTree } from "#src/lib/remove-tree.ts";
import { createRipExpiryTarget } from "#src/targets/rip-expire.ts";
import { loadCollectionPolicy } from "#src/policy.ts";

const now = Temporal.Instant.from("2026-10-24T12:00:00Z").epochMilliseconds;
const config = {
  repo_roots: [],
  repos: [],
  scratch_roots: [],
  delete_roots: [],
  regenerable_ignored: [],
  session_grace_hours: 24,
  ignore_unreadable_procs: [],
  graveyard_min_age_hours: 24,
  graveyard_pressure_undo_minutes: 10,
  protected: [],
};
async function fixture() {
  const temp = await mkdtemp(join(tmpdir(), "disk-recover-"));
  const root = join(temp, "graveyard");
  await mkdir(root);
  const records: string[] = [];
  const pathByName = new Map<string, string>();
  return {
    temp,
    root,
    path: temp,
    async payload(name: string, bytes: number, age = 700_000) {
      const path = join(root, name);
      const file = await open(path, "w");
      await file.truncate(bytes);
      await file.close();
      await utimes(path, 1, 1);
      records.push(
        `${Temporal.Instant.fromEpochMilliseconds(now - age).toString()}\t/original\t${path}`,
      );
      await writeFile(join(root, ".record"), records.join("\n"));
      pathByName.set(name, path);
      return path;
    },
    options(extra: Record<string, unknown> = {}) {
      return {
        config,
        env: { RIP_GRAVEYARD: root },
        path: temp,
        now,
        state: join(temp, "state"),
        yes: true,
        log: (_line: string) => {},
        immutable: () => false,
        statfs: (_path: string) => ({ bavail: 1000, bsize: 1 }),
        ...extra,
      };
    },
    pathByName,
    [Symbol.asyncDispose]: () => rm(temp, { recursive: true, force: true }),
  };
}

test("logical unlink without available-byte recovery is unmet", async () => {
  await using f = await fixture();
  const path = await f.payload("sparse", 16 * 1024 * 1024);
  const result = await recoverGraveyard("1KiB", f.options());
  expect(result.unlinked_logical_bytes).toBe(16 * 1024 * 1024);
  expect(result.available_before).toBe(1000);
  expect(result.available_after).toBe(1000);
  expect(result.outcome).toBe("needs_more");
  expect(recoverExit(result)).toBe(1);
  expect(existsSync(path)).toBe(false);
});

test("undo-window candidates report paths, eligibility and shortfall without deletion", async () => {
  await using f = await fixture();
  const path = await f.payload("young", 4096, 590_000);
  const result = await recoverGraveyard("1KiB", f.options());
  expect(result.eligible_at).toStrictEqual([
    {
      path,
      eligible_at: Temporal.Instant.fromEpochMilliseconds(
        now + 10_000,
      ).toString(),
    },
  ]);
  expect(result.shortfall_bytes).toBe(24);
  expect(existsSync(path)).toBe(true);
});

test("recover expires only payloads older than the collection age at available space", async () => {
  await using f = await fixture();
  const policyPath = join(REPO_ROOT, "tools/disk-reclaim/reclaim.toml");
  const loaded = await loadCollectionPolicy(policyPath);
  expect(loaded.isOk()).toBe(true);
  if (loaded.isErr()) return;
  const availableGiB = loaded.value.recoverHeadroomGiB;
  const minimumAgeMs = Math.floor(
    loaded.value.graveyardMinAgeMinutesAt(availableGiB) * 60_000,
  );
  const younger = await f.payload(
    "younger-than-policy",
    4096,
    minimumAgeMs - 60_000,
  );
  const older = await f.payload(
    "older-than-policy",
    4096,
    minimumAgeMs + 60_000,
  );
  const availableBytes = availableGiB * 1024 ** 3;
  const goalGiB = availableGiB + 1;
  const result = await recoverGraveyard(
    `${goalGiB}GiB`,
    f.options({
      policyPath,
      statfs: () => ({ bavail: availableBytes, bsize: 1 }),
    }),
  );
  expect(result.eligible_payloads).toStrictEqual([older]);
  expect(result.eligible_at).toStrictEqual([
    {
      path: younger,
      eligible_at: Temporal.Instant.fromEpochMilliseconds(
        now - minimumAgeMs + 60_000 + minimumAgeMs,
      ).toString(),
    },
  ]);
  expect(result.deleted_payloads).toStrictEqual([older]);
  expect(existsSync(younger)).toBe(true);
  expect(existsSync(older)).toBe(false);
});

test("recover rounds a fractional policy age up to integer milliseconds", async () => {
  await using f = await fixture();
  const policyPath = join(REPO_ROOT, "tools/disk-reclaim/reclaim.toml");
  const loaded = await loadCollectionPolicy(policyPath);
  expect(loaded.isOk()).toBe(true);
  if (loaded.isErr()) return;

  const targetAgeMinutes = 437.300025;
  const position =
    (targetAgeMinutes - loaded.value.undoWindowMinutes) /
    (loaded.value.graveyardMinAgeHours * 60 - loaded.value.undoWindowMinutes);
  const availableGiB =
    loaded.value.denyHeadroomGiB +
    (loaded.value.recoverHeadroomGiB - loaded.value.denyHeadroomGiB) * position;
  const availableBytes = availableGiB * 1024 ** 3;
  const minimumAgeMinutes = loaded.value.graveyardMinAgeMinutesAt(
    availableBytes / 1024 ** 3,
  );
  const exactMinimumAgeMs = minimumAgeMinutes * 60_000;
  expect(Number.isInteger(exactMinimumAgeMs)).toBe(false);
  const minimumAgeMs = Math.ceil(exactMinimumAgeMs);
  const younger = await f.payload("fractional-young", 4096, minimumAgeMs - 1);
  const older = await f.payload("fractional-old", 4096, minimumAgeMs + 1);

  const result = await recoverGraveyard(
    `${availableGiB + 1}GiB`,
    f.options({
      policyPath,
      statfs: () => ({ bavail: availableBytes, bsize: 1 }),
    }),
  );

  expect(result.errors).toStrictEqual([]);
  expect(result.eligible_payloads).toStrictEqual([older]);
  expect(result.eligible_at).toStrictEqual([
    {
      path: younger,
      eligible_at: Temporal.Instant.fromEpochMilliseconds(now + 1).toString(),
    },
  ]);
  expect(result.deleted_payloads).toStrictEqual([older]);
  expect(existsSync(younger)).toBe(true);
  expect(existsSync(older)).toBe(false);
});

test("recover returns an unknown outcome when the graveyard age policy is unreadable", async () => {
  await using f = await fixture();
  const path = await f.payload("kept-on-policy-error", 4096);
  const policyPath = join(f.temp, "missing-policy.toml");

  const result = await recoverGraveyard("1KiB", f.options({ policyPath }));

  expect(result.outcome).toBe("unknown");
  expect(result.errors.join("\n")).toContain("graveyard age policy");
  expect(result.errors.join("\n")).toContain("collection policy: cannot read");
  expect(result.errors.join("\n")).toContain(policyPath);
  expect(result.deleted_payloads).toStrictEqual([]);
  expect(existsSync(path)).toBe(true);
});

test("open-deleted payload can leave available bytes unchanged and goal unmet", async () => {
  await using f = await fixture();
  const path = await f.payload("held-open", 4096);
  const file = await open(path, "r");
  const result = await recoverGraveyard("1KiB", f.options());
  expect(result.unlinked_logical_bytes).toBe(4096);
  expect(result.available_after).toBe(1000);
  expect(result.outcome).toBe("needs_more");
  await file.close();
});

test("long non-TTY wait emits five-second heartbeat to stderr logger", async () => {
  await using f = await fixture();
  await f.payload("heartbeat-candidate", 1024);
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  let measurements = 0;
  const result = await recoverGraveyard(
    "1KiB",
    f.options({
      log: undefined,
      withinMs: 8_000,
      statfs: async () => {
        measurements += 1;
        if (measurements === 3) await Bun.sleep(5_150);
        return { bavail: 1000, bsize: 1 };
      },
    }),
  );
  const lines = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
  stderr.mockRestore();
  expect(result.outcome).toBe("needs_more");
  expect(process.stderr.isTTY).not.toBe(true);
  expect(lines).toContain("elapsed");
}, 10_000);

test("recover waits within its work budget and proceeds when the holder releases", async () => {
  await using f = await fixture();
  const path = await f.payload("candidate", 1024);
  const holder = {
    pid: process.pid,
    host: hostname(),
    what: "fixture-holder",
    since: Temporal.Now.instant().toString(),
  };
  const lock = tryAcquire(join(f.temp, "state", "lock"), holder);
  expect(lock.ok).toBe(true);
  if (!lock.ok) return;
  const lines: string[] = [];
  const release = Bun.sleep(2_000).then(lock.release);
  const started = performance.now();
  const result = await recoverGraveyard(
    "1KiB",
    f.options({ withinMs: 10_000, log: (line: string) => lines.push(line) }),
  );
  await release;
  expect(performance.now() - started).toBeGreaterThanOrEqual(1_900);
  expect(lines.some((line) => line.includes("fixture-holder"))).toBe(true);
  expect(result.deleted_payloads).toStrictEqual([path]);
  expect(result.errors).toStrictEqual([]);
  expect(await hasForegroundWaiter(join(f.temp, "state"))).toBe(false);
});

test("recover returns busy with holder and elapsed wait when within expires", async () => {
  await using f = await fixture();
  await f.payload("candidate", 1024);
  const holder = {
    pid: process.pid,
    host: hostname(),
    what: "fixture-holder",
    since: Temporal.Now.instant().toString(),
  };
  const lock = tryAcquire(join(f.temp, "state", "lock"), holder);
  expect(lock.ok).toBe(true);
  if (!lock.ok) return;
  const started = performance.now();
  const result = await recoverGraveyard("1KiB", f.options({ withinMs: 250 }));
  const elapsed = performance.now() - started;
  lock.release();
  expect(result.outcome).toBe("busy");
  expect(recoverExit(result)).toBe(3);
  expect(elapsed).toBeGreaterThanOrEqual(200);
  const diagnostic = result.errors[0] ?? "";
  expect(diagnostic).toMatch(/lock stayed busy for [\d.]+s/u);
  expect(diagnostic).toContain("fixture-holder");
  expect(await hasForegroundWaiter(join(f.temp, "state"))).toBe(false);
});

test("rip expiry yields its lock after one payload to a waiting recover", async () => {
  await using f = await fixture();
  const timerPayload = await f.payload("timer-first", 1024, 800_000);
  const recoverPayload = await f.payload("recover-second", 1024, 700_000);
  const previousRoot = process.env["RIP_GRAVEYARD"];
  process.env["RIP_GRAVEYARD"] = f.root;
  using _restoreRoot = {
    [Symbol.dispose]: () => {
      if (previousRoot === undefined) delete process.env["RIP_GRAVEYARD"];
      else process.env["RIP_GRAVEYARD"] = previousRoot;
    },
  };
  const entered = Promise.withResolvers<void>();
  const continueFirst = Promise.withResolvers<void>();
  let pause = true;
  const timerDeleted: string[] = [];
  const logs: string[] = [];
  const expiry = createRipExpiryTarget({
    availableBytes: () => 0,
    remove: async (path, options) => {
      if (pause) {
        pause = false;
        entered.resolve();
        await continueFirst.promise;
      }
      const removed = await removeTree(path, {
        ...options,
        immutable: () => false,
      });
      if (removed.ok) timerDeleted.push(path);
      return removed;
    },
  });
  const state = join(f.temp, "state");
  const timer = run([expiry.target], {
    context: {
      mode: "plan",
      config,
      log: (line) => {
        logs.push(line);
      },
    },
    state,
    yes: true,
    explicit: ["rip-expire"],
    headroom: { drives: [] },
  });
  await entered.promise;
  const foreground = recoverGraveyard(
    "1KiB",
    f.options({
      withinMs: 10_000,
      statfs: () => ({ bavail: 0, bsize: 1 }),
    }),
  );
  const waiterDeadline = performance.now() + 2_000;
  while (
    !(await hasForegroundWaiter(state)) &&
    performance.now() < waiterDeadline
  )
    await Bun.sleep(5);
  const waiterRegistered = await hasForegroundWaiter(state);
  continueFirst.resolve();
  const [timerResult, recoverResult] = await Promise.all([timer, foreground]);
  expect(waiterRegistered).toBe(true);
  expect(timerResult.exit).toBe(0);
  expect(timerDeleted).toStrictEqual([timerPayload]);
  expect(recoverResult.deleted_payloads).toStrictEqual([recoverPayload]);
  expect(existsSync(timerPayload)).toBe(false);
  expect(existsSync(recoverPayload)).toBe(false);
  expect(logs.some((line) => line.includes("foreground capacity waiter"))).toBe(
    true,
  );
  expect(await hasForegroundWaiter(state)).toBe(false);
});

test("lock contention is busy exit 3 while work-window end is needs_more exit 1", async () => {
  await using f = await fixture();
  const path = await f.payload("candidate", 1024);
  const holder = {
    pid: process.pid,
    host: hostname(),
    what: "fixture-holder",
    since: Temporal.Now.instant().toString(),
  };
  const lock = tryAcquire(join(f.temp, "state", "lock"), holder);
  expect(lock.ok).toBe(true);
  if (!lock.ok) return;
  const busy = await recoverGraveyard("1KiB", f.options({ lockWaitS: 0 }));
  expect(busy.outcome).toBe("busy");
  expect(recoverExit(busy)).toBe(3);
  lock.release();
  let clockTick = 0;
  const ended = await recoverGraveyard(
    "1KiB",
    f.options({
      clock: () => {
        clockTick += 1;
        return clockTick;
      },
      withinMs: 1,
    }),
  );
  expect(ended.outcome).toBe("needs_more");
  expect(recoverExit(ended)).toBe(1);
  expect(existsSync(path)).toBe(true);
});

test("cancel records partial result and maps to 130", async () => {
  await using f = await fixture();
  const path = await f.payload("first", 1024);
  const controller = new AbortController();
  const result = await recoverGraveyard(
    "1KiB",
    f.options({
      log: (line: string) => {
        if (line.includes("logical unlinked")) controller.abort();
      },
      signal: controller.signal,
      statfs: () => ({ bavail: 1000, bsize: 1 }),
    }),
  );
  expect(result.outcome).toBe("cancelled");
  expect(recoverExit(result)).toBe(130);
  expect(existsSync(path)).toBe(false);
  expect(result.receipt).not.toBeNull();
  expect(result.output).not.toBeNull();
  expect(await readFile(result.output ?? "", "utf8")).toContain(
    '"unlinked_logical_bytes":1024',
  );
  expect(await readFile(result.receipt ?? "", "utf8")).toContain(
    '"target":"recover"',
  );
});

test("stops before next payload when available-byte goal is reached", async () => {
  await using f = await fixture();
  const first = await f.payload("a-first", 1024);
  const next = await f.payload("z-next", 1024);
  const result = await recoverGraveyard(
    "1KiB",
    f.options({
      statfs: () => ({ bavail: existsSync(first) ? 1000 : 1024, bsize: 1 }),
    }),
  );
  expect(result.outcome).toBe("met");
  expect(result.deleted_payloads).toStrictEqual([first]);
  expect(existsSync(next)).toBe(true);
});

test("already-met available-byte goal deletes nothing", async () => {
  await using f = await fixture();
  const path = await f.payload("kept", 1024);
  const result = await recoverGraveyard("1KB", f.options());
  expect(result.outcome).toBe("met");
  expect(recoverExit(result)).toBe(0);
  expect(result.unlinked_logical_bytes).toBe(0);
  expect(existsSync(path)).toBe(true);
});
