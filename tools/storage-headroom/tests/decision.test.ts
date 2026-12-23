import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import {
  assess,
  loadStorageHeadroom,
} from "@dotfiles/shared/src/storage-headroom.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import { decisionOf, runHook as runHookProcess } from "#tests/helpers.ts";
import { decoded } from "@dotfiles/shared/src/decode.ts";

// The host-drive cases measure the WSL host drive itself (/mnt/c): declared, so elsewhere SKIPs.
const NO_WSL_HOST_DRIVE = !existsSync("/mnt/c");

const HOOK = "enforce-storage-headroom.ts";
// Each assertion starts a fresh Bun hook process. Keep a bounded allowance for host contention
// instead of using a five-second test deadline as a correctness assertion.
setDefaultTimeout(30_000);

// A fixture workspace with a sparse-free, real 2 MiB target/ file, so `du` measures it.
function workspace(): { root: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "cargo-ws-"));
  writeFileSync(
    join(root, "Cargo.toml"),
    '[workspace]\nmembers = ["crates/a"]\n',
  );
  mkdirSync(join(root, "crates", "a"), { recursive: true });
  writeFileSync(
    join(root, "crates", "a", "Cargo.toml"),
    '[package]\nname = "a"\n',
  );
  mkdirSync(join(root, "target", "debug", "incremental"), {
    recursive: true,
  });
  writeFileSync(
    join(root, "target", "debug", "incremental", "blob"),
    Buffer.alloc(2 * 1024 * 1024, 1),
  );
  return { root, home: mkdtempSync(join(tmpdir(), "cargo-home-")) };
}

const bash = (command: string) => ({
  tool_name: "Bash",
  tool_input: { command },
  cwd: "/home/fuyu/dotfiles",
});

const GiB = 1024 ** 3;
test.each([
  {
    type: 0x01021994,
    free: 50,
    expected: "deny",
    message: "95.0% inodes used",
  },
  {
    type: 0x858458f6,
    free: 0,
    expected: "deny",
    message: "100.0% inodes used",
  },
  {
    type: 0x01021994,
    free: 150,
    expected: undefined,
    message: "85.0% inodes used",
  },
  { type: 0x01021994, free: 151, expected: undefined, message: undefined },
  { type: 0xef53, free: 0, expected: undefined, message: undefined },
])(
  "RAM inode thresholds with healthy bytes: %j",
  ({ type, free, expected, message }) => {
    const root = mkdtempSync(join(tmpdir(), "inode-fixture-"));
    const fixture = cachedConfig(
      (c) => {
        for (const row of Object.values(c.drive)) {
          row["deny_gib"] = 0;
          row["deny_pct"] = 0;
          row["warn_gib"] = 0;
          row["warn_pct"] = 0;
        }
        c.drive["tmp"] = {
          label: "fixture tmp",
          path: root,
          deny_gib: 0,
          deny_pct: 0,
        };
      },
      100 * GiB,
      200 * GiB,
    );
    const dir = join(
      fixture.home,
      ".cache",
      "claude-hooks",
      "storage-headroom",
    );
    writeFileSync(
      join(dir, `${createHash("sha1").update(root).digest("hex")}.statfs.json`),
      JSON.stringify({
        free: 100 * GiB,
        total: 200 * GiB,
        type,
        files: 1000,
        ffree: free,
        at: Number(fixture.env["STORAGE_HEADROOM_NOW_MS"]),
      }),
    );
    fixture.env["TMPDIR"] = root;
    const result = runHook(HOOK, bash("touch output"), fixture.env);
    expect(decisionOf(result.stdout)?.permissionDecision).toBe(expected);
    expect(message === undefined ? result.stdout : "").toBe("");
    expect(message === undefined ? "" : result.stdout).toContain(message ?? "");
    expect(runHook(HOOK, bash("disk-reclaim plan"), fixture.env).stdout).toBe(
      "",
    );
  },
);
const fixtureSpace = new Map<string, { free: number; total: number }>();

function runHook(
  name: string,
  payload: unknown,
  env: Record<string, string> = {},
  cwd?: string,
) {
  const home = env["HOME"];
  const space = home === undefined ? undefined : fixtureSpace.get(home);
  if (home !== undefined && space !== undefined) {
    const now =
      env["STORAGE_HEADROOM_NOW_MS"] === undefined
        ? Temporal.Now.instant().epochMilliseconds
        : Number(env["STORAGE_HEADROOM_NOW_MS"]);
    cachedSpace(home, "/mnt/c", space.free, space.total, now);
    cachedSpace(home, "/", space.free, space.total, now);
  }
  return runHookProcess(name, payload, env, cwd);
}

function cachedSpace(
  home: string,
  path: string,
  free: number,
  total: number,
  at: number,
): void {
  const dir = join(home, ".cache", "claude-hooks", "storage-headroom");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${createHash("sha1").update(path).digest("hex")}.statfs.json`),
    JSON.stringify({
      free,
      total,
      at,
    }),
  );
}

function cachedReclaimPlan(home: string): void {
  const dir = join(home, ".cache", "claude-hooks", "storage-headroom");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "reclaim-plan.json"),
    JSON.stringify({
      generated_at: Temporal.Now.instant().epochMilliseconds,
      candidates: [
        { name: "finished-cache", bytes: 2 * GiB },
        { name: "stale-target", bytes: GiB },
      ],
    }),
  );
}

function cachedConfig(
  edit: (c: Doc) => void,
  free: number,
  total: number,
): { env: Record<string, string>; home: string } {
  const home = mkdtempSync(join(tmpdir(), "storage-cache-home-"));
  const now = Temporal.Now.instant().epochMilliseconds;
  fixtureSpace.set(home, { free, total });
  cachedSpace(home, "/mnt/c", free, total, now);
  cachedSpace(home, "/", free, total, now);
  // TMPDIR points at the fixture home so the hook's /tmp measurement reads the injected value,
  // not the live tmpfs of this machine.
  cachedSpace(home, home, free, total, now);
  return {
    env: {
      ...config(edit),
      HOME: home,
      TMPDIR: home,
      STORAGE_HEADROOM_NOW_MS: String(now),
    },
    home,
  };
}

// Fixtures are CONFIG files, not env overrides: each preset is the real storage-headroom.toml
// with a few numbers changed, written to a temp file the hook reads via STORAGE_HEADROOM_CONFIG.
// A threshold no real drive can satisfy makes the gate go red deterministically; a zero
// threshold makes it green. The hook reads real statfs numbers either way.
const REAL = join(REPO_ROOT, "agents/hooks/storage-headroom.toml");

// The shape of storage-headroom.toml as the fixtures edit it. Declared here and parsed with zod, so
// the real file is checked on read; a Row is loose on purpose, because the invalid-config tests
// write a wrong type ("thirty") and an unknown key ("comand") into it.
const Scalar = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
type Scalar = z.infer<typeof Scalar>;
const Row = z.record(z.string(), Scalar);
type Row = z.infer<typeof Row>;
const Doc = z.object({
  schema: z.number(),
  sparse_required_above_mb: z.number(),
  drive: z.record(z.string(), Row),
  deny: Row,
  launcher: z.array(Row),
  budget: z.array(Row),
  measure: Row,
  tmp: Row,
});
type Doc = z.infer<typeof Doc>;

function scalar(v: Scalar): string {
  if (Array.isArray(v))
    return `[${v.map((s) => JSON.stringify(s)).join(", ")}]`;
  if (typeof v === "string") return JSON.stringify(v);
  return String(v);
}

const body = (row: Row): string[] =>
  Object.entries(row).map(([k, v]) => `${k} = ${scalar(v)}`);

// A minimal TOML writer for this schema (Bun parses TOML but does not emit it).
function toToml(doc: Doc): string {
  const out = [
    `schema = ${doc.schema}`,
    `sparse_required_above_mb = ${doc.sparse_required_above_mb}`,
  ];
  for (const [sub, t] of Object.entries(doc.drive))
    out.push(`[drive.${sub}]`, ...body(t));
  out.push("[deny]", ...body(doc.deny));
  for (const item of doc.launcher) out.push("[[launcher]]", ...body(item));
  for (const item of doc.budget) out.push("[[budget]]", ...body(item));
  out.push("[measure]", ...body(doc.measure), "[tmp]", ...body(doc.tmp));
  return `${out.join("\n")}\n`;
}

const driveRow = (c: Doc, name: string): Row => {
  expect(c.drive[name]).toBeDefined();
  return c.drive[name] ?? {};
};
const firstBudget = (c: Doc): Row => {
  expect(c.budget[0]).toBeDefined();
  return c.budget[0] ?? {};
};

function config(edit: (c: Doc) => void): Record<string, string> {
  const c = decoded(Doc, Bun.TOML.parse(readFileSync(REAL, "utf8")));
  edit(c);
  const path = join(
    mkdtempSync(join(tmpdir(), "storage-cfg-")),
    "storage-headroom.toml",
  );
  writeFileSync(path, toToml(c));
  // A private HOME: a valid fixture is stored as last-known-good under HOME, so a shared HOME would collect one snapshot per fixture.
  return {
    STORAGE_HEADROOM_CONFIG: path,
    HOME: mkdtempSync(join(tmpdir(), "storage-cfg-home-")),
  };
}

// A line is min(GiB, pct% of the drive): to force a line at a size, the share must not undercut it,
// so a non-zero size gets 100% and a zero size 0%.
const pct = (gibLine: number): number => (gibLine > 0 ? 100 : 0);
const drives = (host: number, guest: number, hostWarn: number) => (c: Doc) => {
  driveRow(c, "host")["deny_gib"] = host;
  driveRow(c, "host")["deny_pct"] = pct(host);
  driveRow(c, "host")["stop_gib"] = host > 0 ? host / 2 : 0;
  driveRow(c, "guest")["deny_gib"] = guest;
  driveRow(c, "guest")["deny_pct"] = pct(guest);
  driveRow(c, "host")["warn_gib"] = hostWarn;
  driveRow(c, "host")["warn_pct"] = pct(hostWarn);
};
const FULL = config(drives(1_000_000, 1_000_000, 60));
const EMPTY = config(drives(0, 0, 0));
const WARN_ONLY = config(drives(0, 0, 1_000_000));

// The 2026-10-05 rented box: an absolute size meant for a 1 TB disk, a small share of this one.
const SMALL_SHARE = config((c) => {
  driveRow(c, "host")["deny_gib"] = 1_000_000;
  driveRow(c, "host")["deny_pct"] = 0;
  driveRow(c, "guest")["deny_gib"] = 1_000_000;
  driveRow(c, "guest")["deny_pct"] = 0;
});

// A healthy machine (50 of 100 GiB free, lines at 10/20 GiB), so only the config decides.
const healthy = () => cachedConfig(drives(10, 10, 20), 50 * GiB, 100 * GiB);
const snapshotPath = (env: Record<string, string>) =>
  join(
    env["HOME"] ?? "",
    ".cache",
    "claude-hooks",
    "storage-headroom",
    `${createHash("sha1")
      .update(env["STORAGE_HEADROOM_CONFIG"] ?? "")
      .digest("hex")}.last-good.json`,
  );
// Edit the live file in place, as the 2026-12-09 incident did: same path, new content.
const corrupt = (env: Record<string, string>) => {
  const path = env["STORAGE_HEADROOM_CONFIG"] ?? "";
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      /deny_gib = \d+/u,
      'deny_gib = "thirty"',
    ),
  );
};

const budget = (warn: number, hostWarn = 0) =>
  config((c) => {
    drives(0, 0, hostWarn)(c);
    firstBudget(c)["warn_gib"] = warn;
    firstBudget(c)["deny_gib"] = Math.max(warn + 1, 80);
  });

describe("enforce-storage-headroom", () => {
  test.each([5, 15, 30])(
    "positive rate durations preserve decisions with %s GiB free",
    (freeGib) => {
      const fixture = (durations: boolean) =>
        cachedConfig(
          (c) => {
            drives(10, 10, 20)(c);
            for (const row of Object.values(c.drive)) {
              delete row["rate_red_minutes"];
              delete row["rate_yellow_minutes"];
              if (durations) {
                row["rate_red_minutes"] = 0.001;
                row["rate_yellow_minutes"] = 100_000;
              }
            }
          },
          freeGib * GiB,
          100 * GiB,
        );
      const baselineFixture = fixture(false);
      const withRateFixture = fixture(true);
      const baseline = loadStorageHeadroom(
        baselineFixture.env["STORAGE_HEADROOM_CONFIG"] ?? "",
      );
      const withRate = loadStorageHeadroom(
        withRateFixture.env["STORAGE_HEADROOM_CONFIG"] ?? "",
      );
      expect(baseline.errors).toStrictEqual([]);
      expect(withRate.errors).toStrictEqual([]);
      const measurement = { free: freeGib * GiB, total: 100 * GiB };
      expect(
        withRate.drives.map((drive) => assess(drive, measurement)),
      ).toStrictEqual(
        baseline.drives.map((drive) => assess(drive, measurement)),
      );
      const baselineRun = runHook(HOOK, bash("cp x y"), baselineFixture.env);
      const withRateRun = runHook(HOOK, bash("cp x y"), withRateFixture.env);
      expect(withRateRun.code).toBe(baselineRun.code);
      expect(withRateRun.stdout).toBe(baselineRun.stdout);
      expect(withRateRun.stderr).toBe(baselineRun.stderr);
    },
  );

  test.each([0, -1, "thirty"])(
    "rate durations reject non-positive or non-numeric value %s",
    (value) => {
      const r = runHook(
        HOOK,
        bash("cp x y"),
        config((c) => {
          driveRow(c, "host")["rate_red_minutes"] = value;
          driveRow(c, "guest")["rate_yellow_minutes"] = value;
        }),
      );
      const reason = decisionOf(r.stdout)?.permissionDecisionReason ?? "";
      expect(reason).toContain(
        "drive.host.rate_red_minutes: expected a positive duration",
      );
      expect(reason).toContain(
        "drive.guest.rate_yellow_minutes: expected a positive duration",
      );
    },
  );

  test("a line is the smaller of its size and its share: a huge size with a 0% share does not deny", () => {
    const r = runHook(HOOK, bash("cargo build"), SMALL_SHARE);
    expect(r.code).toBe(0);
    expect(decisionOf(r.stdout)?.permissionDecision).not.toBe("deny");
  });

  test("the deny reason names the measured value and deny line", () => {
    const r = runHook(HOOK, bash("cargo build"), FULL);
    expect(decisionOf(r.stdout)?.permissionDecisionReason).toContain(
      "deny line",
    );
  });

  test("warn_pct without warn_gib, and a share over 100, are config errors", () => {
    const r = runHook(
      HOOK,
      bash("cp x y"),
      config((c) => {
        delete driveRow(c, "host")["warn_gib"];
        driveRow(c, "guest")["deny_pct"] = 150;
      }),
    );
    const reason = decisionOf(r.stdout)?.permissionDecisionReason ?? "";
    expect(reason).toContain("drive.host: warn_gib and warn_pct go together");
    expect(reason).toContain(
      "drive.guest.deny_pct: a percentage of the drive must be within 0..100",
    );
  });

  test.each([
    "systemd-run --user --unit=probe julia probe.jl",
    "agent-resource-run --manifest m.json",
    "cd ~/Workspace/example-search-rs && cargo build --release",
    "cargo test -p core",
    "julia --project=. scripts/run.jl",
    "example-search run --config x.toml",
    "time nice julia probe.jl",
    "FOO=1 env BAR=2 cargo bench",
    "mise run test",
    "mise run lint",
    "mise run check",
    "m t",
    "m l",
  ])(
    "denies launcher %s when headroom is gone, with measured numbers",
    (command) => {
      const r = runHook(HOOK, bash(command), FULL);
      expect(r.code).toBe(0);
      const d = decisionOf(r.stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain(
        "free space: disk-reclaim run --tier blind --yes",
      );
      expect(d?.permissionDecisionReason).toMatch(
        /free (?:\d+ bytes \(\d+\.\d GiB\)|unmeasured)/u,
      );
    },
    30_000,
  );

  test("host AND guest short come back in ONE deny naming both", () => {
    const d = decisionOf(runHook(HOOK, bash("cargo build"), FULL).stdout);
    expect(d?.permissionDecision).toBe("deny");
    expect(d?.permissionDecisionReason).toContain("host C:");
    expect(d?.permissionDecisionReason).toContain("guest /");
  });

  test.skipIf(NO_WSL_HOST_DRIVE)(
    "an unreadable Windows drive denies compute on WSL",
    () => {
      const cfg = config((c) => {
        drives(0, 0, 0)(c);
        driveRow(c, "host")["path"] = "/missing-wsl-host-drive";
      });
      const d = decisionOf(runHook(HOOK, bash("cargo build"), cfg).stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain("could not be measured");
    },
  );

  test("allows only the cleanup and read-only allowlist when full", () => {
    for (const command of [
      "df -h / /mnt/c",
      "du -sh ~/.julia/compiled",
      "dust -d 2 /",
      "mise run reclaim",
      "m reclaim:builds",
      "disk-reclaim",
      "disk-reclaim plan --tier owner",
      "disk-reclaim run --tier blind --yes",
      "disk-reclaim delete /tmp/approved --yes",
      "storage-headroom",
      "storage-headroom --json",
      "ls -la",
      "jj workspace forget x",
      "jj abandon x",
      "jj st",
      "jj log",
      "jj workspace list",
      "rr text 'storage-headroom'",
    ]) {
      const r = runHook(HOOK, bash(command), FULL);
      expect(r.code).toBe(0);
      expect(decisionOf(r.stdout)).toBeNull();
    }
  });

  test("allows cargo clean only when cwd or manifest directory has Cargo.toml", () => {
    const { root } = workspace();
    const outside = mkdtempSync(join(tmpdir(), "not-cargo-"));
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    for (const command of [
      "cargo clean",
      "cargo clean -p a",
      "cargo clean --package a",
      `cargo clean --manifest-path ${join(root, "crates", "a", "Cargo.toml")}`,
    ]) {
      const cwd = command.includes("--manifest-path") ? outside : root;
      expect(
        decisionOf(runHook(HOOK, { ...bash(command), cwd }, env).stdout),
      ).toBeNull();
    }
    for (const command of [
      "cargo clean",
      "cargo clean -p a",
      "cargo clean --manifest-path missing/Cargo.toml",
      "cargo clean --target-dir /tmp/target",
    ]) {
      const d = decisionOf(
        runHook(HOOK, { ...bash(command), cwd: outside }, env).stdout,
      );
      expect(d?.permissionDecision).toBe("deny");
    }
  });

  test("allows released agx worker commands below the deny line", () => {
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    for (const subcommand of ["run", "check", "ls", "judge", "stats"]) {
      expect(
        decisionOf(runHook(HOOK, bash(`agx worker ${subcommand}`), env).stdout),
      ).toBeNull();
    }
    expect(
      decisionOf(runHook(HOOK, bash("agx worker unknown"), env).stdout)
        ?.permissionDecision,
    ).toBe("deny");
    expect(
      decisionOf(runHook(HOOK, bash("agx run"), env).stdout)
        ?.permissionDecision,
    ).toBe("deny");
    expect(
      decisionOf(runHook(HOOK, bash("agx worker stats && cp x y"), env).stdout)
        ?.permissionDecision,
    ).toBe("deny");
  });

  test("denies every non-allowlisted tool call under the deny line", () => {
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    for (const payload of [
      bash("cp -r source destination"),
      {
        tool_name: "Write",
        tool_input: { file_path: "/tmp/file", content: "x" },
      },
      bash("ls && cp x y"),
    ]) {
      const d = decisionOf(runHook(HOOK, payload, env).stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason?.split("\n")[0]).toBe(
        "[dotfiles:storage-headroom] free space: disk-reclaim run --tier blind --yes",
      );
      expect(d?.permissionDecisionReason).toContain(
        `deny line ${10 * GiB} bytes (10.0 GiB)`,
      );
      expect(d?.permissionDecisionReason).toContain("Allowlist:");
    }
    for (const command of [
      "disk-reclaim delete /tmp/approved --yes",
      "df -h",
      "jj workspace forget x",
    ]) {
      expect(decisionOf(runHook(HOOK, bash(command), env).stdout)).toBeNull();
    }
  });

  test("denial names the short disk, byte line, and cached reclaim sizes", () => {
    const { env, home } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    cachedReclaimPlan(home);
    const d = decisionOf(runHook(HOOK, bash("cp x y"), env).stdout);
    expect(d?.permissionDecisionReason).toContain("host C: (WSL vhdx) free");
    expect(d?.permissionDecisionReason).toContain(`${5 * GiB} bytes (5.0 GiB)`);
    expect(d?.permissionDecisionReason).toContain(
      `${10 * GiB} bytes (10.0 GiB)`,
    );
    expect(d?.permissionDecisionReason).toContain(
      "finished-cache 2147483648 bytes (2.0 GiB)",
    );
    expect(d?.permissionDecisionReason).toContain(
      "disk-reclaim run --tier blind --yes",
    );
  });

  test("allows only small Write/Edit operations under the session scratchpad below deny", () => {
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    const scratchpad = `/tmp/claude-${process.getuid?.() ?? ""}/session/scratchpad`;
    for (const payload of [
      {
        tool_name: "Write",
        tool_input: { file_path: scratchpad, content: "small recovery brief" },
      },
      {
        tool_name: "Edit",
        tool_input: { file_path: scratchpad, new_string: "small replacement" },
      },
    ]) {
      const d = decisionOf(runHook(HOOK, payload, env).stdout);
      expect(d?.permissionDecision).toBe("allow");
      expect(d?.permissionDecisionReason).toContain("session scratchpad");
    }

    const large = decisionOf(
      runHook(
        HOOK,
        {
          tool_name: "Write",
          tool_input: {
            file_path: scratchpad,
            content: "x".repeat(64 * 1024 + 1),
          },
        },
        env,
      ).stdout,
    );
    expect(large?.permissionDecision).toBe("deny");

    const repoFile = decisionOf(
      runHook(
        HOOK,
        {
          tool_name: "Write",
          tool_input: {
            file_path: "/workspace/recovery.md",
            content: "small recovery brief",
          },
        },
        env,
      ).stdout,
    );
    expect(repoFile?.permissionDecision).toBe("deny");
  });

  test("calls above warn pass silently, and between the lines carry a reclaim warning", () => {
    const above = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      30 * GiB,
      100 * GiB,
    );
    for (const payload of [
      bash("cp x y"),
      { tool_name: "Write", tool_input: {} },
      {
        tool_name: "Write",
        tool_input: {
          file_path: `/tmp/claude-${process.getuid?.() ?? ""}/session/scratchpad`,
          content: "small recovery brief",
        },
      },
    ]) {
      expect(decisionOf(runHook(HOOK, payload, above.env).stdout)).toBeNull();
    }
    const between = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      15 * GiB,
      100 * GiB,
    );
    const d = decisionOf(runHook(HOOK, bash("cp x y"), between.env).stdout);
    expect(d?.permissionDecision).toBeUndefined();
    expect(d?.additionalContext).toContain("15.0 GiB");
    expect(d?.additionalContext).toContain("disk-reclaim plan");
    const launcher = decisionOf(
      runHook(HOOK, bash("cargo build"), between.env).stdout,
    );
    expect(launcher?.permissionDecision).toBe("deny");
  });

  test("uses a fresh statfs cache entry", () => {
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    const d = decisionOf(runHook(HOOK, bash("cp x y"), env).stdout);
    expect(d?.permissionDecision).toBe("deny");
    expect(d?.permissionDecisionReason).toContain("5.0 GiB");
  });

  test("the first deny advice line points to disk-reclaim", () => {
    const parsed = Result.try({
      try: () => Bun.TOML.parse(readFileSync(REAL, "utf8")),
      catch: (error: unknown) => error,
    });
    expect(parsed.isOk()).toBe(true);
    expect(parsed.isOk()).toBe(true);
    if (!parsed.isOk()) return;
    const parsedConfig = decoded(
      z.object({ deny: z.object({ advice: z.string() }) }),
      parsed.value,
    );
    expect(parsedConfig.deny.advice.split("\n")[0]).toContain(
      "disk-reclaim run",
    );
  });

  test("STORAGE_ASSERT_OVERRIDE does not bypass the universal deny line", () => {
    const r = runHook(
      HOOK,
      bash("STORAGE_ASSERT_OVERRIDE=1 cargo build"),
      FULL,
    );
    expect(decisionOf(r.stdout)?.permissionDecision).toBe("deny");
  });

  test("passes silently with headroom", () => {
    const r = runHook(HOOK, bash("cargo build"), EMPTY);
    expect(r.code).toBe(0);
    expect(decisionOf(r.stdout)).toBeNull();
    expect(r.stderr).not.toContain("storage-headroom");
  });

  test.skipIf(NO_WSL_HOST_DRIVE)(
    "warns non-launchers below the warn line and denies launchers",
    () => {
      const r = runHook(HOOK, bash("cp x y"), WARN_ONLY);
      const d = decisionOf(r.stdout);
      expect(d?.permissionDecision).toBeUndefined();
      expect(d?.additionalContext).toContain(
        "[dotfiles:storage-headroom] WARNING",
      );
      expect(
        decisionOf(runHook(HOOK, bash("julia probe.jl"), WARN_ONLY).stdout)
          ?.permissionDecision,
      ).toBe("deny");
    },
  );

  describe("cargo target budget", () => {
    const TINY = budget(0.001);
    const HUGE = budget(1000);

    test("over budget: warns with the workspace-root target and its incremental share", () => {
      const { root, home } = workspace();
      const r = runHook(
        HOOK,
        { ...bash("cargo build"), cwd: join(root, "crates", "a") },
        { ...TINY, HOME: home },
      );
      const d = decisionOf(r.stdout);
      expect(d?.permissionDecision).toBeUndefined();
      expect(d?.additionalContext).toContain(
        `cargo target ${join(root, "target")} is `,
      );
      expect(d?.additionalContext).toContain("incremental");
      expect(d?.additionalContext).toContain("CARGO_INCREMENTAL=0");
    });

    test("a full target denies direct Cargo and mise tasks, while cleanup stays available", () => {
      const { root, home } = workspace();
      const full = config((c) => {
        drives(0, 0, 0)(c);
        firstBudget(c)["warn_gib"] = 0.0005;
        firstBudget(c)["deny_gib"] = 0.001;
      });
      for (const command of ["cargo test", "mise run test", "m t"]) {
        const r = runHook(
          HOOK,
          { ...bash(command), cwd: root },
          { ...full, HOME: home },
        );
        const d = decisionOf(r.stdout);
        expect(d?.permissionDecision).toBe("deny");
        expect(d?.permissionDecisionReason).toContain(join(root, "target"));
        expect(d?.permissionDecisionReason).toContain("incremental");
      }
      for (const command of ["cargo clean", "mise run reclaim:builds"]) {
        const r = runHook(
          HOOK,
          { ...bash(command), cwd: root },
          { ...full, HOME: home },
        );
        expect(decisionOf(r.stdout)).toBeNull();
      }
    });

    test("an unsizeable target cannot bypass the build limit", () => {
      const { root, home } = workspace();
      const fakeBin = mkdtempSync(join(tmpdir(), "storage-fake-bin-"));
      writeFileSync(join(fakeBin, "du"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      const r = runHook(
        HOOK,
        { ...bash("mise run test"), cwd: root },
        { ...EMPTY, HOME: home, PATH: fakeBin },
      );
      const d = decisionOf(r.stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain("could not be sized");
    });

    test("a zero KiB target is measured", () => {
      const { root, home } = workspace();
      const fakeBin = mkdtempSync(join(tmpdir(), "storage-fake-bin-"));
      writeFileSync(join(fakeBin, "du"), '#!/bin/sh\necho "0\t$2"\n', {
        mode: 0o755,
      });
      const r = runHook(
        HOOK,
        { ...bash("mise run test"), cwd: root },
        {
          ...HUGE,
          HOME: home,
          PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
        },
      );
      expect(r.stdout).not.toContain("could not be sized");
    });

    test("under budget: silent", () => {
      const { root, home } = workspace();
      const r = runHook(
        HOOK,
        { ...bash("cargo test"), cwd: root },
        { ...HUGE, HOME: home },
      );
      expect(r.stdout).toBe("");
    });

    test("follows a leading `cd` and CARGO_TARGET_DIR in the command text", () => {
      const { root, home } = workspace();
      const cd = runHook(
        HOOK,
        { ...bash(`cd ${root} && cargo build`), cwd: home },
        { ...TINY, HOME: home },
      );
      expect(decisionOf(cd.stdout)?.additionalContext).toContain(
        join(root, "target"),
      );
      const shared = join(root, "target");
      const env = runHook(
        HOOK,
        { ...bash(`CARGO_TARGET_DIR=${shared} cargo build`), cwd: home },
        { ...TINY, HOME: home },
      );
      expect(decisionOf(env.stdout)?.additionalContext).toContain(
        `cargo target ${shared} is `,
      );
    });

    test.skipIf(NO_WSL_HOST_DRIVE)(
      "the drive warning and the target warning arrive in ONE decision",
      () => {
        const { root, home } = workspace();
        const r = runHook(
          HOOK,
          { ...bash("cargo build"), cwd: root },
          { ...budget(0.001, 1_000_000), HOME: home },
        );
        const decision = decisionOf(r.stdout);
        expect(decision?.permissionDecision).toBe("deny");
        const ctx = decision?.additionalContext ?? "";
        expect(ctx).toContain("[dotfiles:storage-headroom] WARNING host C:");
        expect(ctx).toContain("cargo target");
      },
    );
  });

  describe("config", () => {
    test("the committed storage-headroom.toml is valid", () => {
      const r = runHook(HOOK, bash("ls -la"), {});
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    });

    test("an invalid config denies non-allowlisted calls with EVERY error in one decision", () => {
      const bad = config((c) => {
        driveRow(c, "host")["deny_gib"] = "thirty"; // wrong type
        expect(c.launcher[0]).toBeDefined();
        (c.launcher[0] ?? {})["comand"] = "typo"; // unknown key
      });
      const d = decisionOf(runHook(HOOK, bash("cp x y"), bad).stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain(
        "drive.host.deny_gib: expected a non-negative number",
      );
      expect(d?.permissionDecisionReason).toContain(
        "launcher[0]: unknown key 'comand'",
      );
      expect(d?.permissionDecisionReason).toContain("invalid");
    });

    describe("last-known-good", () => {
      const typo = "deny_gib: expected a non-negative number";

      test("a config that validates is stored as the last-known-good", () => {
        const fixture = healthy();
        expect(existsSync(snapshotPath(fixture.env))).toBe(false);
        expect(runHook(HOOK, bash("cp x y"), fixture.env).stdout).toBe("");
        const stored = readFileSync(snapshotPath(fixture.env), "utf8");
        expect(stored).toContain(
          JSON.stringify(
            readFileSync(fixture.env["STORAGE_HEADROOM_CONFIG"] ?? "", "utf8"),
          ),
        );
        // Atomic: the temp file was renamed away.
        expect(
          readdirSync(dirname(snapshotPath(fixture.env))).filter((n) =>
            n.endsWith(".tmp"),
          ),
        ).toStrictEqual([]);
      });

      test("an invalid config with a snapshot is allowed with a warning naming the errors", () => {
        const fixture = healthy();
        runHook(HOOK, bash("cp x y"), fixture.env);
        corrupt(fixture.env);
        const r = runHook(HOOK, bash("cp x y"), fixture.env);
        const d = decisionOf(r.stdout);
        expect(d?.permissionDecision).toBeUndefined();
        expect(d?.additionalContext).toContain(
          fixture.env["STORAGE_HEADROOM_CONFIG"] ?? "",
        );
        expect(d?.additionalContext).toContain(typo);
        expect(d?.additionalContext).toContain("last-known-good");
        expect(d?.additionalContext).toContain(
          Temporal.Instant.fromEpochMilliseconds(
            Number(fixture.env["STORAGE_HEADROOM_NOW_MS"]),
          ).toString(),
        );
      });

      test("the snapshot's policy decides, not the invalid file's", () => {
        const fixture = cachedConfig(drives(10, 10, 20), 5 * GiB, 100 * GiB);
        const low = runHook(HOOK, bash("cp x y"), fixture.env);
        expect(decisionOf(low.stdout)?.permissionDecision).toBe("deny");
        corrupt(fixture.env);
        const d = decisionOf(runHook(HOOK, bash("cp x y"), fixture.env).stdout);
        expect(d?.permissionDecision).toBe("deny");
        expect(d?.permissionDecisionReason).toContain("deny line");
        expect(d?.additionalContext).toContain(typo);
      });

      test("an invalid config with no snapshot is denied, naming the file and the fix", () => {
        const fixture = healthy();
        corrupt(fixture.env);
        const d = decisionOf(runHook(HOOK, bash("cp x y"), fixture.env).stdout);
        expect(d?.permissionDecision).toBe("deny");
        const reason = d?.permissionDecisionReason ?? "";
        expect(reason).toContain(fixture.env["STORAGE_HEADROOM_CONFIG"] ?? "");
        expect(reason).toContain(typo);
        expect(reason).toContain("no last-known-good snapshot");
        expect(reason).toContain("Fix:");
      });

      test.each([
        ["not JSON", () => "{not json"],
        ["wrong shape", () => JSON.stringify({ schema: 1, toml: 7 })],
        [
          "another path",
          (env: Record<string, string>) =>
            JSON.stringify({
              schema: 1,
              path: "/elsewhere/storage-headroom.toml",
              saved_at_ms: 1,
              toml: readFileSync(env["STORAGE_HEADROOM_CONFIG"] ?? "", "utf8"),
            }),
        ],
        [
          "text that no longer validates",
          (env: Record<string, string>) =>
            JSON.stringify({
              schema: 1,
              path: env["STORAGE_HEADROOM_CONFIG"],
              saved_at_ms: 1,
              toml: 'schema = 1\n[drive.host]\ndeny_gib = "thirty"\n',
            }),
        ],
      ])("a corrupt snapshot (%s) counts as none", (_name, snapshot) => {
        const fixture = healthy();
        corrupt(fixture.env);
        mkdirSync(dirname(snapshotPath(fixture.env)), { recursive: true });
        writeFileSync(snapshotPath(fixture.env), snapshot(fixture.env));
        const d = decisionOf(runHook(HOOK, bash("cp x y"), fixture.env).stdout);
        expect(d?.permissionDecision).toBe("deny");
        expect(d?.permissionDecisionReason).toContain("no last-known-good");
      });
    });

    test("omitting the Windows drive cannot silently disarm the gate", () => {
      const bad = config((c) => {
        c.drive = Object.fromEntries(
          Object.entries(c.drive).filter(([name]) => name !== "host"),
        );
      });
      const d = decisionOf(runHook(HOOK, bash("cargo build"), bad).stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain("drive.host: required");
    });

    test("omitting deny.advice cannot silently disarm the gate", () => {
      const bad = config((c) => {
        delete c.deny["advice"];
      });
      const d = decisionOf(runHook(HOOK, bash("cp x y"), bad).stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain("deny.advice");
    });

    test("the emergency floor must remain below the launch-denial line", () => {
      const bad = config((c) => {
        driveRow(c, "host")["deny_gib"] = 20;
        driveRow(c, "host")["stop_gib"] = 30;
      });
      const d = decisionOf(runHook(HOOK, bash("cp x y"), bad).stdout);
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain(
        "drive.host.stop_gib: must be below deny_gib",
      );
    });

    test("unparseable TOML is reported as such", () => {
      const path = join(
        mkdtempSync(join(tmpdir(), "storage-cfg-")),
        "broken.toml",
      );
      writeFileSync(path, "schema = = 1\n");
      const d = decisionOf(
        runHook(HOOK, bash("cp x y"), { STORAGE_HEADROOM_CONFIG: path }).stdout,
      );
      expect(d?.permissionDecision).toBe("deny");
      expect(d?.permissionDecisionReason).toContain("is not valid TOML");
    });

    test('a new budget is config only: locate = "path" sizes a fixed directory', () => {
      const cache = mkdtempSync(join(tmpdir(), "julia-compiled-"));
      writeFileSync(join(cache, "blob"), Buffer.alloc(2 * 1024 * 1024, 1));
      const cfg = config((c) => {
        drives(0, 0, 0)(c);
        c.budget.push({
          name: "fixture cache",
          launchers: ["julia"],
          locate: "path",
          path: cache,
          warn_gib: 0.001,
          advice: "prune old versions.",
        });
      });
      const home = mkdtempSync(join(tmpdir(), "cargo-home-"));
      const d = decisionOf(
        runHook(HOOK, bash("julia probe.jl"), { ...cfg, HOME: home }).stdout,
      );
      expect(d?.additionalContext).toContain(`fixture cache ${cache} is `);
      expect(d?.additionalContext).toContain("prune old versions.");
    });
  });

  test("passes non-disk-writing tools below the deny line", () => {
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    for (const tool_name of [
      "Read",
      "Grep",
      "Glob",
      "SendMessage",
      "ListAgents",
      "AskUserQuestion",
      "TaskStop",
      "ToolSearch",
      "mcp__example__read_resource",
    ]) {
      expect(
        decisionOf(runHook(HOOK, { tool_name, tool_input: {} }, env).stdout),
      ).toBeNull();
    }
  });

  test("still gates disk-writing tools below the deny line", () => {
    const { env } = cachedConfig(
      (c) => {
        drives(10, 10, 20)(c);
      },
      5 * GiB,
      100 * GiB,
    );
    for (const tool_name of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
      const d = decisionOf(
        runHook(HOOK, { tool_name, tool_input: {} }, env).stdout,
      );
      expect(d?.permissionDecision).toBe("deny");
    }
    expect(
      decisionOf(runHook(HOOK, bash("cp x y"), env).stdout)?.permissionDecision,
    ).toBe("deny");
  });
});
