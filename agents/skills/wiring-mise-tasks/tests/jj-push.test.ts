import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

const SCRIPT = fileURLToPath(import.meta.resolve("#scripts/jj-push.ts"));
const dirs: string[] = [];
const INTEGRATION_TIMEOUT_MS = 30_000;
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function fixture(pushInitially = true) {
  const dir = mkdtempSync(join(tmpdir(), "jj-push-test-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  const bin = join(dir, "bin");
  const remote = join(dir, "remote");
  const pushNoopMarker = join(dir, "push-noop");
  mkdirSync(root);
  mkdirSync(bin);
  const binaries = [
    ["bun", process.execPath],
    ["jj", Bun.which("jj")],
    ["mise", Bun.which("mise")],
    ["git", Bun.which("git")],
  ] satisfies [string, string | null][];
  for (const [name, binary] of binaries) {
    expect(
      binary,
      `${name} is required for jj push integration tests`,
    ).toBeTruthy();
    if (binary === null) continue;
    if (name !== "jj") {
      symlinkSync(binary, join(bin, name));
      continue;
    }
    const wrapper = join(bin, name);
    await standIn(
      wrapper,
      `#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = Bun.argv.slice(2);
if (
  args[0] === "git" &&
  args[1] === "push" &&
  existsSync(${JSON.stringify(pushNoopMarker)})
) {
  process.stdout.write("Nothing changed\\n");
  process.exit(0);
}
const result = spawnSync(${JSON.stringify(binary)}, args, {
  env: process.env,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
`,
    );
  }
  const config = join(dir, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "jj push test"\nemail = "push@example.invalid"\n[signing]\nbehavior = "drop"\n',
  );
  const env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    JJ_CONFIG: config,
    PATH: `${bin}:/usr/bin:/bin`,
    MISE_TRUSTED_CONFIG_PATHS: root,
    MISE_GLOBAL_CONFIG_FILE: join(dir, "no-global.toml"),
    MISE_USE_TOML: "1",
    MISE_YES: "1",
  };
  const runAt = (
    cwd: string,
    cmd: string[],
    extra: Record<string, string> = {},
  ) =>
    Bun.spawnSync(cmd, {
      cwd,
      env: { ...env, ...extra },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
  const run = (cmd: string[], extra: Record<string, string> = {}) =>
    runAt(root, cmd, extra);
  const jj = (...args: string[]) => {
    const result = run(["jj", ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const jjAt = (cwd: string, ...args: string[]) => {
    const result = runAt(cwd, ["jj", ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  writeFileSync(
    join(root, "mise.toml"),
    `[tasks.push]\nrun = ${JSON.stringify(`bun ${SCRIPT}`)}\n`,
  );
  writeFileSync(join(root, "base.txt"), "base\n");
  jj("git", "init", "--no-colocate");
  jj("commit", "-m", "fixture base");
  jj("bookmark", "create", "alpha", "-r", "@-");
  jj("git", "init", "--no-colocate", remote);
  const bare = join(remote, ".jj/repo/store/git");
  jj("git", "remote", "add", "origin", bare);
  if (pushInitially) jj("git", "push", "-b", "alpha");
  const push = (flags: string[] = []) =>
    run(["mise", "run", "push", "--", ...flags]);
  const remoteHead = () =>
    jj("log", "--no-graph", "-r", "alpha@origin", "-T", "commit_id");
  return {
    dir,
    root,
    remote,
    bare,
    env,
    run,
    runAt,
    jj,
    jjAt,
    push,
    pushNoopMarker,
    remoteHead,
  };
}

describe("jj push", () => {
  test(
    "first push creates alpha@origin and the second push is a no-op",
    async () => {
      const f = await fixture(false);
      const first = f.push();
      expect(first.exitCode, first.stderr.toString()).toBe(0);
      expect(first.stdout.toString()).toContain("fixture base");
      const local = f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id");
      expect(f.remoteHead()).toBe(local);
      const mirror = join(f.dir, "mirror");
      f.jj("git", "clone", "--no-colocate", f.bare, mirror);
      expect(
        f.jjAt(
          mirror,
          "log",
          "--no-graph",
          "-r",
          "alpha@origin",
          "-T",
          "commit_id",
        ),
      ).toBe(local);
      const second = f.push();
      expect(second.exitCode, second.stderr.toString()).toBe(0);
      expect(second.stdout.toString()).toContain("nothing to push");
      expect(f.remoteHead()).toBe(local);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "dry-run lists a new bookmark without creating it remotely",
    async () => {
      const f = await fixture(false);
      const result = f.push(["--dry-run"]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain("fixture base");
      expect(f.jj("bookmark", "list", "--all-remotes")).not.toContain(
        "@origin",
      );
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "unrelated jj failures remain loud and non-zero",
    async () => {
      const f = await fixture(false);
      f.jj("git", "remote", "remove", "origin");
      const result = f.push();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("fetching origin failed");
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "creates the bookmark even when another origin bookmark has all its commits",
    async () => {
      const f = await fixture(false);
      f.jj("bookmark", "create", "other", "-r", "alpha");
      f.jj("git", "push", "--remote", "origin", "-b", "other");
      const result = f.push();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain(
        "creating alpha@origin (no new commits)",
      );
      expect(result.stdout.toString()).not.toContain("fixture base");
      expect(f.remoteHead()).toBe(
        f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id"),
      );
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "a listing failure is not treated as a missing remote bookmark",
    async () => {
      const f = await fixture(false);
      f.jj("bookmark", "delete", "alpha");
      const result = f.push();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("listing remote_bookmarks");
      expect(result.stderr.toString()).toContain(
        "Revision `alpha` doesn't exist",
      );
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "prints and pushes commits ahead of alpha@origin",
    async () => {
      const f = await fixture();
      writeFileSync(join(f.root, "ahead.txt"), "ahead\n");
      f.jj("describe", "-m", "ahead commit");
      f.jj("bookmark", "set", "alpha", "-r", "@");
      const r = f.push();
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toContain("ahead commit");
      const pushed = f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      expect(r.stdout.toString()).toContain(
        `verified commit ${pushed} at alpha@origin`,
      );
      expect(f.remoteHead()).toBe(pushed);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "fails when jj reports no change and a fresh fetch shows the old commit",
    async () => {
      const f = await fixture();
      writeFileSync(join(f.root, "ahead.txt"), "ahead\n");
      f.jj("describe", "-m", "ahead commit");
      f.jj("bookmark", "set", "alpha", "-r", "@");
      const expected = f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      const actual = f.remoteHead();
      writeFileSync(f.pushNoopMarker, "");

      const result = f.push();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(`expected alpha=${expected}`);
      expect(result.stderr.toString()).toContain(
        `actual alpha@origin=${actual}`,
      );
      expect(f.remoteHead()).toBe(actual);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "nothing ahead is a successful no-op",
    async () => {
      const f = await fixture();
      const before = f.remoteHead();
      const r = f.push();
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toContain("nothing to push");
      expect(f.remoteHead()).toBe(before);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "refuses when alpha has diverged from alpha@origin",
    async () => {
      const f = await fixture();
      const mirror = join(f.dir, "mirror");
      f.jj("git", "clone", "--no-colocate", f.bare, mirror);
      f.jjAt(mirror, "bookmark", "track", "alpha@origin");
      f.jjAt(mirror, "new", "alpha@origin");
      writeFileSync(join(mirror, "remote.txt"), "remote commit\n");
      f.jjAt(mirror, "describe", "-m", "remote commit");
      f.jjAt(mirror, "bookmark", "set", "alpha", "-r", "@");
      f.jjAt(mirror, "git", "push", "-b", "alpha");
      const remoteExpected = f.jjAt(
        mirror,
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      writeFileSync(join(f.root, "local.txt"), "local commit\n");
      f.jj("describe", "-m", "local commit");
      f.jj("bookmark", "set", "alpha", "-r", "@");
      const r = f.push();
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("mise run pull");
      expect(f.remoteHead()).toBe(remoteExpected);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "dry-run prints the list without pushing",
    async () => {
      const f = await fixture();
      writeFileSync(join(f.root, "ahead.txt"), "ahead\n");
      f.jj("describe", "-m", "ahead commit");
      f.jj("bookmark", "set", "alpha", "-r", "@");
      const before = f.remoteHead();
      const r = f.push(["--dry-run"]);
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toContain("ahead commit");
      expect(f.remoteHead()).toBe(before);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test(
    "refuses a conflicted alpha bookmark",
    async () => {
      const f = await fixture();
      const rev = f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id");
      // Build a conflicted descendant by merging two edits of the same file.
      f.jj("new", rev);
      writeFileSync(join(f.root, "base.txt"), "left\n");
      f.jj("describe", "-m", "left edit");
      const left = f.jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
      f.jj("new", rev);
      writeFileSync(join(f.root, "base.txt"), "right\n");
      f.jj("describe", "-m", "right edit");
      const right = f.jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
      f.jj("new", left, right);
      f.jj("bookmark", "set", "alpha", "-r", "@");
      const r = f.push();
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("unresolved conflicts");
    },
    INTEGRATION_TIMEOUT_MS,
  );
});
