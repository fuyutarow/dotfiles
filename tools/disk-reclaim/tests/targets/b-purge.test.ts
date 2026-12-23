import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tempRoot as allocateTempRoot } from "#tests/fixtures/temp.ts";
import { purge, purgeRip } from "#src/targets/purge.ts";
import { ripExpiryCandidates } from "#src/targets/rip-expire.ts";
import { main as reclaimMain } from "#src/reclaim.ts";
import { loadConfig } from "#src/engine.ts";
import { loadCollectionPolicy } from "#src/policy.ts";
import { purgeCandidates } from "#src/targets/purge.ts";
import {
  existingGraveyards,
  graveyardCandidates,
} from "#src/lib/graveyards.ts";
import { countEntries } from "#src/lib/purge-progress.ts";
import type { Context } from "#src/targets/index.ts";
import type { LivenessFacts, LivenessSnapshot } from "#src/liveness/facts.ts";

const roots: string[] = [];
function restoreDirectories(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return;
  chmodSync(path, stat.mode | 0o700);
  for (const name of readdirSync(path)) restoreDirectories(join(path, name));
}
const tempRoot = (prefix: string) => {
  const root = allocateTempRoot(prefix);
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) {
    restoreDirectories(root);
    rmSync(root, { recursive: true, force: true });
  }
});

async function purgeTty(
  keys: string,
): Promise<{ code: number; out: string; root: string }> {
  const root = tempRoot("disk-reclaim-purge-tty-");
  const grave = join(root, "grave");
  const procDir = join(root, "proc");
  mkdirSync(procDir);
  mkdirSync(grave);
  writeFileSync(join(grave, "keep"), "fixture\n");
  mkdirSync(join(grave, "nested", "deep"), { recursive: true });
  writeFileSync(join(grave, "nested", "deep", "file"), "fixture\n");
  const old =
    Temporal.Now.instant().subtract({ hours: 48 }).epochMilliseconds / 1000;
  utimesSync(join(grave, "keep"), old, old);
  utimesSync(join(grave, "nested"), old, old);
  writeFileSync(
    join(grave, ".record"),
    ["keep", "nested"]
      .map(
        (name) =>
          `${Temporal.Instant.fromEpochMilliseconds(old * 1000).toString()}\t/original/${name}\t${join(grave, name)}`,
      )
      .join("\n"),
  );
  let raw = "";
  let typed = false;
  const script = `const { main } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "tools/disk-reclaim/src/reclaim.ts")).href)}); const { purge } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "tools/disk-reclaim/src/targets/purge.ts")).href)}); process.exitCode = await main(["run", "purge", "--interactive"], [purge]);`;
  await using terminal = new Bun.Terminal({
    cols: 80,
    rows: 24,
    data(term, data) {
      raw += new TextDecoder().decode(data);
      if (!typed && raw.includes("Type yes to continue")) {
        typed = true;
        term.write(keys);
      }
    },
  });
  const proc = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      HOME: root,
      TMPDIR: dirname(root),
      RIP_GRAVEYARD: grave,
      XDG_DATA_HOME: join(root, "xdg"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_STATE_HOME: join(root, "state"),
      RECLAIM_STATE_DIR: join(root, "state/reclaim"),
      RECLAIM_UNIT_PROC_ROOT: procDir,
    },
    terminal,
  });
  const code = await Promise.race([
    proc.exited,
    Bun.sleep(8_000).then(() => {
      proc.kill();
      return -1;
    }),
  ]);
  return { code, out: raw, root };
}

test("purge removes 500/400 tree without following a symlink outside it", async () => {
  const root = tempRoot("disk-reclaim-purge-");
  const procDir = join(root, "proc");
  mkdirSync(procDir);
  const grave = join(root, "grave");
  const tree = join(grave, "arena");
  const outside = join(root, "outside");
  mkdirSync(join(tree, "snap"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(tree, "snap", "page"), "fixture");
  writeFileSync(join(outside, "keep"), "untouched");
  const old =
    Temporal.Now.instant().subtract({ hours: 48 }).epochMilliseconds / 1000;
  utimesSync(tree, old, old);
  symlinkSync(outside, join(tree, "live-store"));
  chmodSync(join(tree, "snap", "page"), 0o400);
  chmodSync(join(tree, "snap"), 0o500);
  chmodSync(tree, 0o500);
  const candidate = {
    id: "grave",
    path: grave,
    verdict: "RECLAIM" as const,
    reason: "fixture",
    checks: [],
    bytes: null,
    bytes_kind: "estimate" as const,
    action: { kind: "delete" as const, argv: [] },
    result: null,
  };
  const logs: string[] = [];
  const ctx: Context = {
    mode: "run",
    procDir,
    explicit: false,
    config: {
      repo_roots: [],
      repos: [],
      scratch_roots: [],
      delete_roots: [],
      regenerable_ignored: [],
      session_grace_hours: 24,
      ignore_unreadable_procs: ["sshd"],
    },
    log: (line) => {
      logs.push(line);
    },
  };
  expect(
    (await purgeCandidates({ RIP_GRAVEYARD: grave, USER: "x" }, root)).find(
      (item) => item.path === tree,
    )?.action.argv[0],
  ).toBe("removeTree");
  const result = await purge.act(candidate, ctx);
  expect(result.ok).toBe(true);
  expect(existsSync(tree)).toBe(false);
  expect(readFileSync(join(outside, "keep"), "utf8")).toBe("untouched");
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(
    /^grave: 4 entries removed \(\d+ files and directories, \d+ bytes\)$/u,
  );
});

test("typed confirmation accepts only an exact yes", async () => {
  const { typedYes } = await import("#src/targets/purge.ts");
  expect(typedYes("yes")).toBe(true);
  expect(typedYes(" yes ")).toBe(true);
  expect(typedYes("YES")).toBe(false);
  expect(typedYes("no")).toBe(false);
  expect(typedYes("\u001B")).toBe(false);
  expect(typedYes("\n")).toBe(false);
  expect(typedYes(null)).toBe(false);
});

test("purge planning selects each configured graveyard root", async () => {
  const root = tempRoot("disk-reclaim-graves-");
  const env = {
    HOME: join(root, "home"),
    USER: "fixture",
    RIP_GRAVEYARD: join(root, "grave"),
    XDG_DATA_HOME: join(root, "data"),
  };
  mkdirSync(env.RIP_GRAVEYARD, { recursive: true });
  mkdirSync(join(env.XDG_DATA_HOME, "Trash/files"), { recursive: true });
  mkdirSync(join(env.XDG_DATA_HOME, "Trash/info"), { recursive: true });
  expect(await purgeCandidates(env, env.HOME)).toEqual([]);
});

test("blind rip expiry purges old rip entries only and leaves XDG Trash owner-only", async () => {
  const root = tempRoot("disk-reclaim-blind-rip-expiry-");
  const grave = join(root, "grave");
  const xdg = join(root, "xdg");
  const oldRip = join(grave, "old-rip-entry");
  const oldTrash = join(xdg, "Trash/files/old-trash-entry");
  mkdirSync(oldRip, { recursive: true });
  mkdirSync(oldTrash, { recursive: true });
  writeFileSync(join(oldRip, "data"), "rip fixture");
  writeFileSync(join(oldTrash, "data"), "trash fixture");
  const old =
    Temporal.Now.instant().subtract({ hours: 48 }).epochMilliseconds / 1000;
  utimesSync(oldRip, old, old);
  utimesSync(oldTrash, old, old);
  writeFileSync(
    join(grave, ".record"),
    `${Temporal.Instant.fromEpochMilliseconds(old * 1000).toString()}\t/original\t${oldRip}\n`,
  );

  const candidates = await purgeCandidates(
    {
      HOME: join(root, "home"),
      RIP_GRAVEYARD: grave,
      XDG_DATA_HOME: xdg,
    },
    join(root, "home"),
    {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      ripOnly: true,
    },
  );

  expect(purgeRip.tier).toBe("blind");
  const expired = candidates.find((candidate) => candidate.path === oldRip);
  expect(expired?.verdict).toBe("RECLAIM");
  expect(candidates.map((candidate) => candidate.path)).not.toContain(oldTrash);

  const procDir = join(root, "proc");
  mkdirSync(procDir);
  const logs: string[] = [];
  const ctx: Context = {
    mode: "run",
    procDir,
    config: {
      repo_roots: [],
      repos: [],
      scratch_roots: [],
      delete_roots: [],
      regenerable_ignored: [],
      session_grace_hours: 24,
      ignore_unreadable_procs: [],
    },
    log: (line) => {
      logs.push(line);
    },
  };
  await ripExpiryCandidates({ RIP_GRAVEYARD: grave }, root, { context: ctx });
  const result =
    expired === undefined
      ? { ok: false, bytes_freed: null, error: "missing fixture candidate" }
      : await purgeRip.act(expired, ctx);
  expect(result.ok).toBe(true);
  expect(existsSync(oldRip)).toBe(false);
  expect(existsSync(oldTrash)).toBe(true);
  expect(logs.some((line) => line.includes("entries removed"))).toBe(true);
});

const liveFacts = (uuid: string): LivenessFacts => ({
  sessions: { ok: true, value: [] },
  procStarttime: () => ({ ok: true, value: "1" }),
  environSessionIds: { ok: true, value: [uuid] },
  openPaths: { ok: true, value: [] },
  transcript: { ok: true, value: { exists: true, mtimeMs: 1 } },
  now: Temporal.Now.instant().epochMilliseconds,
  graceHours: 24,
});

function livenessSnapshot(facts: LivenessFacts): LivenessSnapshot {
  return {
    facts: () => facts,
    openPaths: () => ({ open: [], unknown: [] }),
    refresh: () => livenessSnapshot(facts),
  };
}

function recentPurgeFixture(ageMinutes: number) {
  const root = tempRoot("disk-reclaim-pressure-grave-");
  const grave = join(root, "grave");
  const entry = join(grave, "recent");
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "data"), "fixture");
  const now = Temporal.Now.instant().epochMilliseconds;
  const rippedAt = now - ageMinutes * 60_000;
  const ripTime = Temporal.Instant.fromEpochMilliseconds(rippedAt);
  utimesSync(entry, rippedAt / 1000, rippedAt / 1000);
  writeFileSync(
    join(grave, ".record"),
    `${ripTime.toString()}\t/source\t${entry}\n`,
  );
  return {
    root,
    grave,
    entry,
    now,
    env: {
      HOME: join(root, "home"),
      RIP_GRAVEYARD: grave,
      USER: "fixture",
      XDG_DATA_HOME: join(root, "xdg"),
    },
    headroom: (state: "ok" | "warn" | "deny") => ({
      drives: [
        {
          label: "fixture",
          path: root,
          free: state === "deny" ? 1 : 100,
          total: 100,
          deny_line: 10,
          warn_line: null,
          stop_line: null,
          state,
        },
      ],
    }),
  };
}

test("purge uses the collection age from the graveyard filesystem policy", async () => {
  const root = tempRoot("disk-reclaim-policy-purge-");
  const grave = join(root, "grave");
  mkdirSync(grave, { recursive: true });
  const policyPath = join(REPO_ROOT, "tools/disk-reclaim/reclaim.toml");
  const loadedConfig = loadConfig(policyPath);
  expect(loadedConfig.error).toBeNull();
  expect(loadedConfig.config).not.toBeNull();
  const loadedPolicy = await loadCollectionPolicy(policyPath);
  expect(loadedPolicy.isOk()).toBe(true);
  if (loadedConfig.config === null || loadedPolicy.isErr()) return;

  const availableGiB =
    (loadedPolicy.value.recoverHeadroomGiB +
      loadedPolicy.value.denyHeadroomGiB) /
    2;
  const minimumAgeMinutes =
    loadedPolicy.value.graveyardMinAgeMinutesAt(availableGiB);
  const entries = [
    ["younger", Math.floor(minimumAgeMinutes) - 1],
    ["older", Math.ceil(minimumAgeMinutes) + 1],
  ] as const;
  const records: string[] = [];
  const now = Temporal.Now.instant().epochMilliseconds;
  for (const [name, ageMinutes] of entries) {
    const entry = join(grave, name);
    mkdirSync(entry);
    writeFileSync(join(entry, "data"), "fixture");
    const buriedAt = now - ageMinutes * 60_000;
    records.push(
      `${Temporal.Instant.fromEpochMilliseconds(buriedAt).toString()}\t/source\t${entry}`,
    );
  }
  writeFileSync(join(grave, ".record"), records.join("\n"));

  const rows = await purgeCandidates(
    {
      HOME: join(root, "home"),
      RIP_GRAVEYARD: grave,
      USER: "fixture",
      XDG_DATA_HOME: join(root, "xdg"),
    },
    root,
    {
      config: loadedConfig.config,
      now,
      policyPath,
      availableBytes: (path) => {
        expect(path).toBe(grave);
        return availableGiB * 1024 ** 3;
      },
    },
  );
  expect(rows.find((row) => row.path === join(grave, "younger"))?.verdict).toBe(
    "KEEP",
  );
  expect(rows.find((row) => row.path === join(grave, "older"))?.verdict).toBe(
    "RECLAIM",
  );
});

test("recent graveyard entries use the injected deny state and pressure flag", async () => {
  const aboveDeny = recentPurgeFixture(30);
  const above = (
    await purgeCandidates(aboveDeny.env, aboveDeny.root, {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      headroom: aboveDeny.headroom("ok"),
      now: aboveDeny.now,
    })
  ).find((candidate) => candidate.path === aboveDeny.entry);
  expect(above?.verdict).toBe("KEEP");

  const belowDeny = recentPurgeFixture(30);
  const noFlag = (
    await purgeCandidates(belowDeny.env, belowDeny.root, {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      headroom: belowDeny.headroom("deny"),
      now: belowDeny.now,
    })
  ).find((candidate) => candidate.path === belowDeny.entry);
  expect(noFlag?.verdict).toBe("KEEP");
  expect(noFlag?.reason).toBe(
    "recent; host is below the deny line: rerun with --under-pressure to purge",
  );

  const pressured = (
    await purgeCandidates(belowDeny.env, belowDeny.root, {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      headroom: belowDeny.headroom("deny"),
      underPressure: true,
      now: belowDeny.now,
    })
  ).find((candidate) => candidate.path === belowDeny.entry);
  expect(pressured?.verdict).toBe("RECLAIM");
});

test("a deleted graveyard entry with an open path expires under pressure", async () => {
  const fixture = recentPurgeFixture(30);
  const base = liveFacts("3a2afd34-1111-4111-8111-111111111111");
  const liveness: LivenessSnapshot = {
    facts: () => base,
    openPaths: () => ({
      open: [{ pid: 123, via: "fd/1", path: join(fixture.entry, "data") }],
      unknown: [],
    }),
    refresh: () => liveness,
  };
  const candidate = (
    await purgeCandidates(fixture.env, fixture.root, {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      headroom: fixture.headroom("deny"),
      underPressure: true,
      liveness,
      now: fixture.now,
    })
  ).find((item) => item.path === fixture.entry);
  expect(candidate?.verdict).toBe("RECLAIM");
});

test("the configured pressure undo window keeps a newly ripped entry", async () => {
  const fixture = recentPurgeFixture(5);
  const candidate = (
    await purgeCandidates(fixture.env, fixture.root, {
      config: {
        graveyard_min_age_hours: 24,
        graveyard_pressure_undo_minutes: 10,
        scratch_roots: [],
      },
      headroom: fixture.headroom("deny"),
      underPressure: true,
      now: fixture.now,
    })
  ).find((item) => item.path === fixture.entry);
  expect(candidate?.verdict).toBe("KEEP");
  expect(candidate?.reason).toContain("undo window");
});

test("rip graveyard expires a deleted entry even from a live Claude session", async () => {
  const root = tempRoot("disk-reclaim-live-grave-");
  const grave = join(root, "grave");
  const uuid = "3a2afd34-1111-4111-8111-111111111111";
  const dest = join(
    grave,
    "tmp/claude-1002/project",
    uuid,
    "scratchpad/ident/ws",
  );
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "source"), "recover me");
  const now = Temporal.Now.instant().epochMilliseconds;
  const rippedAt = now - 30 * 60_000;
  const ripTime = Temporal.Instant.fromEpochMilliseconds(rippedAt);
  writeFileSync(
    join(grave, ".record"),
    `Time\t Original\t Destination\n${ripTime.toString()}\t/tmp/claude-1002/project/${uuid}/scratchpad/ident/ws\t${dest}\n`,
  );
  utimesSync(join(grave, "tmp"), rippedAt / 1000, rippedAt / 1000);
  const liveness = livenessSnapshot(liveFacts(uuid));

  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    {
      config: {
        graveyard_min_age_hours: 24,
        scratch_roots: ["/tmp/claude-1002"],
      },
      liveness,
      headroom: {
        drives: [
          {
            label: "fixture",
            path: root,
            free: 1,
            total: 100,
            deny_line: 10,
            warn_line: null,
            stop_line: null,
            state: "deny",
          },
        ],
      },
      underPressure: true,
      now,
    },
  );
  const entry = candidates.find(
    (candidate) => candidate.path === join(grave, "tmp"),
  );
  expect(entry?.verdict).toBe("RECLAIM");
  expect(
    candidates.every((candidate) => !candidate.reason.startsWith("empty ")),
  ).toBe(true);
});

test("old rip graveyard entry from a dead session is reclaimable", async () => {
  const root = tempRoot("disk-reclaim-old-grave-");
  const grave = join(root, "grave");
  const uuid = "3a2afd34-1111-4111-8111-111111111111";
  const entry = join(
    grave,
    "tmp/claude-1002/project",
    uuid,
    "scratchpad/ident/ws",
  );
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "source"), "old");
  const old = Temporal.Now.instant().subtract({ hours: 48 });
  writeFileSync(
    join(grave, ".record"),
    `Time\t Original\t Destination\n${old.toString()}\t/tmp/claude-1002/project/${uuid}/scratchpad/ident/ws\t${entry}\n`,
  );
  utimesSync(entry, old.epochMilliseconds / 1000, old.epochMilliseconds / 1000);
  utimesSync(
    join(grave, "tmp"),
    old.epochMilliseconds / 1000,
    old.epochMilliseconds / 1000,
  );
  const liveness = livenessSnapshot({
    ...liveFacts(uuid),
    environSessionIds: { ok: true as const, value: [] },
    transcript: {
      ok: true as const,
      value: { exists: true as const, mtimeMs: 1 },
    },
    now: Temporal.Now.instant().epochMilliseconds,
  });
  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    {
      config: {
        graveyard_min_age_hours: 24,
        scratch_roots: ["/tmp/claude-1002"],
      },
      liveness,
    },
  );
  const candidate = candidates.find((item) => item.path === join(grave, "tmp"));
  expect(candidate?.verdict).toBe("RECLAIM");
});

test("graveyard record time is used and missing records are held regardless of mtime", async () => {
  const root = tempRoot("disk-reclaim-record-grave-");
  const grave = join(root, "grave");
  const recorded = join(grave, "recorded");
  const fallback = join(grave, "fallback");
  mkdirSync(recorded, { recursive: true });
  mkdirSync(fallback);
  writeFileSync(join(recorded, "data"), "recorded");
  writeFileSync(join(fallback, "data"), "mtime");
  const old =
    Temporal.Now.instant().subtract({ hours: 48 }).epochMilliseconds / 1000;
  utimesSync(recorded, old, old);
  utimesSync(fallback, old, old);
  writeFileSync(
    join(grave, ".record"),
    `Time\t Original\t Destination\n${Temporal.Now.instant().toString()}\t/recorded\t${recorded}\n`,
  );
  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    { config: { graveyard_min_age_hours: 24, scratch_roots: [] } },
  );
  expect(candidates.find((item) => item.path === recorded)?.verdict).toBe(
    "KEEP",
  );
  // The unrecorded entry's ctime is fresh (just created), so it is estimated and still recent.
  expect(candidates.find((item) => item.path === fallback)).toMatchObject({
    verdict: "KEEP",
  });
  expect(candidates.find((item) => item.path === fallback)?.reason).toContain(
    "burial time estimated from ctime",
  );
});

for (const ripOnly of [false, true]) {
  test(`unrecorded entry expires on its ctime estimate, reported as estimated (ripOnly=${ripOnly})`, async () => {
    const root = tempRoot("disk-reclaim-ctime-old-");
    const grave = join(root, "grave");
    const payload = join(grave, "unrecorded");
    mkdirSync(payload, { recursive: true });
    writeFileSync(join(payload, "data"), "unrecorded");
    const candidates = await purgeCandidates(
      {
        RIP_GRAVEYARD: grave,
        USER: "fixture",
        XDG_DATA_HOME: join(root, "xdg"),
      },
      root,
      {
        ripOnly,
        config: { graveyard_min_age_hours: 24, scratch_roots: [] },
        // Its ctime was set at creation, so judging 72 hours later sees an old estimate.
        now: Temporal.Now.instant().add({ hours: 72 }).epochMilliseconds,
      },
    );
    const row = candidates.find((item) => item.path === payload);
    expect(row?.verdict).toBe("RECLAIM");
    expect(row?.reason).toMatch(
      /^older than .*; burial time estimated from ctime$/u,
    );
  });
}

test("an unrecorded entry with a recent ctime stays kept, estimated and not unknown", async () => {
  const root = tempRoot("disk-reclaim-ctime-recent-");
  const grave = join(root, "grave");
  const payload = join(grave, "unrecorded");
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, "data"), "unrecorded");
  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    { config: { graveyard_min_age_hours: 24, scratch_roots: [] } },
  );
  const row = candidates.find((item) => item.path === payload);
  expect(row?.verdict).toBe("KEEP");
  expect(row?.reason).toContain("burial time estimated from ctime");
  expect(row?.reason).not.toContain("burial time unknown");
});

test("an unrecorded entry whose ctime is in the future stays kept", async () => {
  const root = tempRoot("disk-reclaim-ctime-future-");
  const grave = join(root, "grave");
  const payload = join(grave, "unrecorded");
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, "data"), "unrecorded");
  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      // The injected clock sits an hour before the real ctime.
      now: Temporal.Now.instant().subtract({ hours: 1 }).epochMilliseconds,
    },
  );
  const row = candidates.find((item) => item.path === payload);
  expect(row?.verdict).toBe("KEEP");
  expect(row?.reason).not.toMatch(/^older than/u);
});

test("an unrecorded symlink keeps its burial unknown and is never estimated", async () => {
  const root = tempRoot("disk-reclaim-ctime-symlink-");
  const grave = join(root, "grave");
  const target = join(root, "target");
  const link = join(grave, "link");
  mkdirSync(grave, { recursive: true });
  mkdirSync(target);
  symlinkSync(target, link);
  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    {
      config: { graveyard_min_age_hours: 24, scratch_roots: [] },
      now: Temporal.Now.instant().add({ hours: 72 }).epochMilliseconds,
    },
  );
  expect(candidates.find((item) => item.path === link)).toMatchObject({
    verdict: "KEEP",
    reason:
      "burial time unknown: missing, unreadable, or invalid burial record",
  });
});

test("a valid record time overrides a fresh ctime", async () => {
  const root = tempRoot("disk-reclaim-ctime-record-");
  const grave = join(root, "grave");
  const payload = join(grave, "recorded");
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, "data"), "recorded");
  // The record says 72 hours ago while the ctime is fresh: the record wins.
  const buried = Temporal.Now.instant().subtract({ hours: 72 }).toString();
  writeFileSync(
    join(grave, ".record"),
    `Time\t Original\t Destination\n${buried}\t/recorded\t${payload}\n`,
  );
  const candidates = await purgeCandidates(
    { RIP_GRAVEYARD: grave, USER: "fixture", XDG_DATA_HOME: join(root, "xdg") },
    root,
    { config: { graveyard_min_age_hours: 24, scratch_roots: [] } },
  );
  const row = candidates.find((item) => item.path === payload);
  expect(row?.verdict).toBe("RECLAIM");
  expect(row?.reason).not.toContain("estimated");
});

test("graveyard candidates include the declared rip and XDG trash content directories", () => {
  const paths = graveyardCandidates(
    { USER: "me", RIP_GRAVEYARD: "/home/me/.local/share/graveyard" },
    "/home/me",
  ).map((g) => g.path);
  expect(paths).toContain("/home/me/.local/share/graveyard");
  expect(paths).toContain("/home/me/.local/share/Trash/files");
  expect(paths).toContain("/home/me/.local/share/Trash/info");
  expect(paths).not.toContain("/home/me/.local/share/Trash");
});

test("graveyard environment overrides select rip and XDG locations and labels", () => {
  const rows = graveyardCandidates(
    { USER: "me", RIP_GRAVEYARD: "/data/grave", XDG_DATA_HOME: "/data/share" },
    "/home/me",
  );
  const paths = rows.map((g) => g.path);
  expect(paths).toContain("/data/grave");
  expect(paths).not.toContain("/home/me/.local/share/graveyard");
  expect(paths).toContain("/data/share/Trash/files");
  expect(paths).not.toContain("/home/me/.local/share/Trash/files");
  expect(rows.every((g) => g.label.length > 0)).toBe(true);
});

test("existing graveyards retain only present directories and allow no matches", () => {
  const candidates = graveyardCandidates(
    { USER: "me", RIP_GRAVEYARD: "/home/me/.local/share/graveyard" },
    "/home/me",
  );
  const present = new Set(["/home/me/.local/share/Trash/files"]);
  expect(
    existingGraveyards(candidates, (path) => present.has(path)).map(
      (g) => g.path,
    ),
  ).toEqual([...present]);
  expect(existingGraveyards(candidates, () => false)).toEqual([]);
});

test("purge progress counts nested entries and symlinks without following links", async () => {
  const root = tempRoot("disk-reclaim-count-");
  mkdirSync(join(root, "a", "b"), { recursive: true });
  writeFileSync(join(root, "a", "b", "f"), "x");
  symlinkSync("/", join(root, "loop"));
  expect(await countEntries(root)).toBe(4);
  expect(await countEntries(join(root, "missing"))).toBe(0);
});

test("interactive purge refuses without a terminal before touching fixture graveyards", async () => {
  const root = tempRoot("disk-reclaim-purge-pipe-");
  const grave = join(root, "grave");
  mkdirSync(grave);
  writeFileSync(join(grave, "keep"), "fixture");
  const result = await reclaimMain(["run", "purge", "--interactive"], [purge]);
  expect(result).toBe(2);
  expect(existsSync(join(grave, "keep"))).toBe(true);
});

test("terminal yes empties fixture graveyards and the purge process exits", async () => {
  const result = await purgeTty("yes\r");
  expect(result.code).toBe(0);
  expect(result.out).toContain("rip graveyard: keep: 1 entries removed");
  expect(existsSync(join(result.root, "grave/keep"))).toBe(false);
  expect(existsSync(join(result.root, "grave"))).toBe(true);
}, 30_000);

test("terminal no, empty answer and Escape abort without removing fixture entries", async () => {
  for (const keys of ["no\r", "\r", "\u001B"]) {
    const result = await purgeTty(keys);
    expect([keys, result.code]).toEqual([keys, 1]);
    expect(existsSync(join(result.root, "grave/keep"))).toBe(true);
  }
}, 30_000);

test("purge reports an unreadable graveyard age policy as an ASK candidate", async () => {
  const root = tempRoot("disk-reclaim-unreadable-policy-purge-");
  const grave = join(root, "grave");
  mkdirSync(grave);
  const payload = join(grave, "old");
  mkdirSync(payload);
  writeFileSync(join(payload, "data"), "fixture");
  writeFileSync(
    join(grave, ".record"),
    `2000-01-01T00:00:00Z\t/source\t${payload}\n`,
  );
  const policyPath = join(root, "missing-policy.toml");

  const rows = await purgeCandidates(
    { HOME: join(root, "home"), RIP_GRAVEYARD: grave, USER: "fixture" },
    root,
    { policyPath },
  );

  expect(rows).toHaveLength(1);
  const failure = rows[0];
  expect(failure?.path).toBeNull();
  expect(failure?.verdict).toBe("ASK");
  expect(failure?.reason).toContain("graveyard age policy");
  expect(failure?.reason).toContain("collection policy: cannot read");
  expect(failure?.reason).toContain(policyPath);
  expect(rows.every((candidate) => candidate.verdict !== "RECLAIM")).toBe(true);
  if (failure === undefined) return;
  const context: Context = {
    mode: "plan",
    config: {
      repo_roots: [],
      repos: [],
      scratch_roots: [],
      delete_roots: [],
      regenerable_ignored: [],
      ignore_unreadable_procs: [],
      session_grace_hours: 24,
    },
    log: () => {},
  };
  expect(purge.recheck).toBeDefined();
  if (purge.recheck === undefined) return;
  expect(await purge.recheck(failure, context)).toEqual(failure);
});

test("purge keeps young payloads and deletes old ones at a fractional policy age", async () => {
  const root = tempRoot("disk-reclaim-purge-fractional-age-");
  const grave = join(root, "grave");
  const procDir = join(root, "proc");
  mkdirSync(grave, { recursive: true });
  mkdirSync(procDir);
  const now = Temporal.Now.instant().epochMilliseconds;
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
  const young = join(grave, "fractional-young");
  const old = join(grave, "fractional-old");
  writeFileSync(young, "young fixture");
  writeFileSync(old, "old fixture");
  utimesSync(young, 1, 1);
  utimesSync(old, 1, 1);
  writeFileSync(
    join(grave, ".record"),
    (
      [
        ["fractional-young", minimumAgeMs - 1],
        ["fractional-old", minimumAgeMs + 1],
      ] as const
    )
      .map(
        ([name, age]) =>
          `${Temporal.Instant.fromEpochMilliseconds(now - age).toString()}\t/original/${name}\t${join(grave, name)}`,
      )
      .join("\n"),
  );

  const rows = await purgeCandidates(
    {
      HOME: root,
      RIP_GRAVEYARD: grave,
      XDG_DATA_HOME: join(root, "xdg"),
    },
    root,
    { now, policyPath, availableBytes: () => availableBytes },
  );
  const youngCandidate = rows.find((candidate) => candidate.path === young);
  const oldCandidate = rows.find((candidate) => candidate.path === old);
  expect(youngCandidate?.verdict).toBe("KEEP");
  expect(oldCandidate?.verdict).toBe("RECLAIM");
  if (oldCandidate === undefined) return;

  const ctx: Context = {
    mode: "run",
    procDir,
    explicit: false,
    config: {
      repo_roots: [],
      repos: [],
      scratch_roots: [],
      delete_roots: [],
      regenerable_ignored: [],
      session_grace_hours: 24,
      ignore_unreadable_procs: [],
    },
    log: () => {},
  };
  expect((await purge.act(oldCandidate, ctx)).ok).toBe(true);
  expect(existsSync(young)).toBe(true);
  expect(existsSync(old)).toBe(false);
});
