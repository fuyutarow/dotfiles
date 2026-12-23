import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodedJson } from "#tests/decode.ts";
import { z } from "#root/zod.ts";
import { runHook } from "#tests/helpers.ts";

const HOOK = "enforce-storage-headroom.ts";
const envelope = z
  .object({
    hookSpecificOutput: z
      .object({
        hookEventName: z.literal("PreToolUse"),
        permissionDecision: z.enum(["allow", "deny"]).optional(),
        permissionDecisionReason: z.string().optional(),
        additionalContext: z.string().optional(),
      })
      .strict(),
  })
  .strict();
const payload = (command = "touch output") => ({
  tool_name: "Bash",
  tool_input: { command },
  cwd: "/tmp",
});

function fixture(deny: number, warn: number) {
  const home = mkdtempSync(join(tmpdir(), "storage-adapter-"));
  const policy = join(home, "policy.toml");
  writeFileSync(
    policy,
    `schema = 1
sparse_required_above_mb = 500
budget = []
[drive.host]
label = "fixture drive"
path = "/"
deny_gib = ${deny}
deny_pct = 100
warn_gib = ${warn}
warn_pct = 100
[tmp]
inode_warn_pct = 85
inode_deny_pct = 95
[deny]
advice = "reclaim"
[[launcher]]
command = "cargo"
subcommands = ["build"]
[measure]
du_timeout_seconds = 1
cache_minutes = 1
`,
  );
  const cache = join(home, ".cache/claude-hooks/storage-headroom");
  mkdirSync(cache, { recursive: true });
  const now = Temporal.Now.instant().epochMilliseconds;
  writeFileSync(
    join(cache, `${createHash("sha1").update("/").digest("hex")}.statfs.json`),
    JSON.stringify({ free: 5 * 1024 ** 3, total: 100 * 1024 ** 3, at: now }),
  );
  return {
    HOME: home,
    STORAGE_HEADROOM_CONFIG: policy,
    STORAGE_HEADROOM_NOW_MS: String(now),
  };
}

function guestDenyFixture() {
  const env = fixture(0, 0);
  const policy = env.STORAGE_HEADROOM_CONFIG;
  writeFileSync(
    policy,
    readFileSync(policy, "utf8").replace(
      "[deny]",
      `[drive.guest]\nlabel = "guest /"\npath = "/"\ndeny_gib = 10\ndeny_pct = 100\n[deny]`,
    ),
  );
  return env;
}

test.each([
  "agx ws gc",
  "agx ws gc --apply",
  "agx ws gc --dry-run",
  "agx ws gc --help",
  "cd /x && agx ws gc --dry-run",
  "cd /x && agx ws gc --apply",
])("guest deny line permits recovery: %s", (command) => {
  expect(runHook(HOOK, payload(command), guestDenyFixture())).toStrictEqual({
    code: 0,
    stdout: "",
    stderr: "",
  });
});

test.each([
  "agx ws gc --abandoned",
  "agx ws gc --apply --abandoned",
  "agx ws gc --apply --dry-run",
  "agx ws gc --dry-run --apply",
  "agx ws gc --dry-run --abandoned",
  "agx ws gc $FLAGS",
  "agx ws new x",
  "agx worker dispatch t",
  "agx ws gc && cp a b",
  "agx ws gc --apply && cp a b",
  "agx worker dispatch t && cp a b",
  "agx ws gc > output",
])("guest deny line rejects other writes: %s", (command) => {
  const result = runHook(HOOK, payload(command), guestDenyFixture());
  expect(result.code).toBe(0);
  expect(
    decodedJson(envelope, result.stdout).hookSpecificOutput.permissionDecision,
  ).toBe("deny");
});

test("invalid hook stdin fails closed with the same stderr and exit", () => {
  const result = runHook(HOOK, "{");
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(
    "[dotfiles:storage-headroom] invalid JSON payload\n",
  );
});

test("silent allow emits no envelope", () => {
  const result = runHook(HOOK, payload(), fixture(0, 0));
  expect(result).toStrictEqual({ code: 0, stdout: "", stderr: "" });
});

test.each([
  "jj workspace add ../unsafe",
  "timeout 2 jj -R . workspace add ../unsafe",
  "jj workspace add --sparse-patterns empty ../unsafe",
])(
  "storage applies only disk pressure to commands owned by ws: %s",
  (command) => {
    expect(runHook(HOOK, payload(command), fixture(0, 0))).toStrictEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
    const result = runHook(HOOK, payload(command), fixture(10, 20));
    const out = decodedJson(envelope, result.stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("fixture drive free");
    expect(out.permissionDecisionReason).not.toContain("workspace add");
    expect(out.permissionDecisionReason).not.toContain("ws add");
  },
);

test("warning maps to additionalContext without a permission decision", () => {
  const result = runHook(HOOK, payload(), fixture(0, 10));
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  const out = decodedJson(envelope, result.stdout).hookSpecificOutput;
  expect(out.permissionDecision).toBeUndefined();
  expect(out.permissionDecisionReason).toBeUndefined();
  // With TMPDIR set (sandboxed runs) the gate appends a "tmp /tmp free ..." clause.
  expect(out.additionalContext).toStartWith(
    "[dotfiles:storage-headroom] WARNING fixture drive free 5.0 GiB (< 10.0 GiB);",
  );
  expect(out.additionalContext).toEndWith("run disk-reclaim plan.");
});

test("deny emits one namespaced permission envelope and exits zero", () => {
  const result = runHook(HOOK, payload(), fixture(10, 20));
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  const out = decodedJson(envelope, result.stdout).hookSpecificOutput;
  expect(out.permissionDecision).toBe("deny");
  expect(out.permissionDecisionReason?.split("\n")[0]).toBe(
    "[dotfiles:storage-headroom] free space: disk-reclaim run --tier blind --yes",
  );
  expect(out.permissionDecisionReason).toContain(
    "fixture drive free 5368709120 bytes (5.0 GiB)",
  );
});

test("launcher denial keeps warning context in the same envelope", () => {
  const result = runHook(HOOK, payload("cargo build"), fixture(0, 10));
  expect(result.code).toBe(0);
  const out = decodedJson(envelope, result.stdout).hookSpecificOutput;
  expect(out.permissionDecision).toBe("deny");
  expect(out.permissionDecisionReason).toContain(
    "cargo build denied at its warn line.",
  );
  expect(out.additionalContext).toContain(
    "[dotfiles:storage-headroom] WARNING fixture drive",
  );
});

test("explicit scratchpad allow maps its reason to the permission envelope", () => {
  const result = runHook(
    HOOK,
    {
      tool_name: "Write",
      tool_input: {
        file_path: `/tmp/claude-${process.getuid?.() ?? ""}/adapter.txt`,
        content: "x",
      },
    },
    fixture(10, 20),
  );
  expect(result.code).toBe(0);
  const out = decodedJson(envelope, result.stdout).hookSpecificOutput;
  expect(out.permissionDecision).toBe("allow");
  expect(out.permissionDecisionReason).toContain(
    "[dotfiles:storage-headroom] allowing Write to write 1 bytes",
  );
});

// GUEST-SELF-HEAL: pressure queues guest-capacity-recover.service through `systemctl --user
// --no-block start`, once per episode, with no permission prompt in the path.
function guestFixture(recoverGib: number, tmpPct?: number) {
  const env = fixture(0, 0);
  const policy = env.STORAGE_HEADROOM_CONFIG;
  const home = env.HOME;
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const calls = join(home, "systemctl.calls");
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh\necho "$@" >> '${calls}'\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    policy,
    readFileSync(policy, "utf8").replace(
      "[deny]",
      `[drive.guest]
label = "guest /"
path = "/"
deny_gib = 1
deny_pct = 100
recover_gib = ${recoverGib}
recover_pct = 100
${tmpPct === undefined ? "" : `tmp_recover_pct = ${tmpPct}`}

[deny]`,
    ),
  );
  return {
    ...env,
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    GUEST_RECOVERY_STATE_DIR: join(home, "state"),
    calls,
  };
}

function queuedCalls(file: string): string[] {
  return existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
}

test("guest / below its recover line queues the recovery unit exactly once per episode", () => {
  const { calls, ...env } = guestFixture(10);
  for (let i = 0; i < 3; i++) runHook(HOOK, payload(), env);
  expect(queuedCalls(calls)).toStrictEqual([
    "--user --no-block start guest-capacity-recover.service",
  ]);
});

test("guest / above its recover line queues nothing", () => {
  const { calls, ...env } = guestFixture(2);
  const result = runHook(HOOK, payload(), env);
  expect(result.code).toBe(0);
  expect(queuedCalls(calls)).toStrictEqual([]);
});

test("a /tmp pressure line crossing queues the unit without any drive pressure", () => {
  const { calls, ...env } = guestFixture(2, 0);
  runHook(HOOK, payload(), env);
  expect(queuedCalls(calls)).toHaveLength(1);
});

test("the queue never changes the verdict: a failing systemctl still allows", () => {
  const { calls, PATH: _PATH, ...env } = guestFixture(10);
  const result = runHook(HOOK, payload(), { ...env, PATH: "/nonexistent" });
  expect(result.code).toBe(0);
  expect(queuedCalls(calls)).toStrictEqual([]);
});

// Below the deny line (5 GiB free, 10 GiB line): read-only Bash is silent; file output and
// disk-growing commands are denied. Decided by effect, see tools/shared/src/storage-headroom.ts.
test.each([
  "cat /proc/1/cmdline | tr '\\0' ' '",
  "cd /home/x && df -h /",
  "duf /",
  "ps -o pid,etime,args -p 1",
  "jq -c . ~/.claude/settings.json",
  "while [ -d /proc/1 ]; do sleep 5; done; df -h /",
  "agx worker ls --running | rg x",
  "agx worker judge some-id accept --note n",
])("read-only Bash below the deny line passes silently: %s", (command) => {
  expect(runHook(HOOK, payload(command), fixture(10, 20))).toStrictEqual({
    code: 0,
    stdout: "",
    stderr: "",
  });
});

test.each([
  "echo x > /home/f",
  "cat a | tee /home/f",
  "cp a b",
  "curl -o f u",
  "cargo build",
  "bun script.ts",
  "ps; echo x > /home/f",
])(
  "file output or disk growth below the deny line is denied: %s",
  (command) => {
    const result = runHook(HOOK, payload(command), fixture(10, 20));
    expect(result.code).toBe(0);
    const out = decodedJson(envelope, result.stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
  },
);

// 2026-12-09: an invalid edit to storage-headroom.toml refused every tool call in every session.
// The gate now judges with the last config that validated, so a bad edit warns instead of blocking.
test("an invalid config with a stored last-known-good allows with a warning; with none it denies", () => {
  const env = fixture(0, 0);
  expect(runHook(HOOK, payload("cp x y"), env)).toStrictEqual({
    code: 0,
    stdout: "",
    stderr: "",
  });
  const policy = readFileSync(env.STORAGE_HEADROOM_CONFIG, "utf8");
  writeFileSync(
    env.STORAGE_HEADROOM_CONFIG,
    policy.replace("schema = 1", "schema = 2"),
  );
  const warned = runHook(HOOK, payload("cp x y"), env);
  expect(warned.code).toBe(0);
  expect(warned.stdout).not.toContain("permissionDecision");
  expect(warned.stdout).toContain("additionalContext");
  expect(warned.stdout).toContain(env.STORAGE_HEADROOM_CONFIG);
  expect(warned.stdout).toContain("schema: expected 1, got 2");
  expect(warned.stdout).toContain("last-known-good");

  const fresh = fixture(0, 0);
  writeFileSync(
    fresh.STORAGE_HEADROOM_CONFIG,
    readFileSync(fresh.STORAGE_HEADROOM_CONFIG, "utf8").replace(
      "schema = 1",
      "schema = 2",
    ),
  );
  const denied = runHook(HOOK, payload("cp x y"), fresh);
  expect(denied.stdout).toContain('"permissionDecision":"deny"');
  expect(denied.stdout).toContain(fresh.STORAGE_HEADROOM_CONFIG);
  expect(denied.stdout).toContain("Fix:");
});
