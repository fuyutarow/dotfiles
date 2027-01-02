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
import { ending } from "@dotfiles/shared/src/program.ts";

const SCRIPT = fileURLToPath(import.meta.resolve("#scripts/jj-push.ts"));
const JJ = Bun.which("jj");
const dirs: string[] = [];
const INTEGRATION_TIMEOUT_MS = 30_000;
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A single-quoted sh word. */
const sh = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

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
    ["jj", JJ],
    ["mise", Bun.which("mise")],
    ["git", Bun.which("git")],
  ] satisfies [string, string | null][];
  for (const [name, binary] of binaries) {
    expect(
      binary,
      `${name} is required for jj push integration tests`,
    ).toBeTruthy();
    if (binary !== null) symlinkSync(binary, join(bin, name));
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
    MISE_STATE_DIR: join(dir, "mise-state"),
    MISE_USE_TOML: "1",
    MISE_YES: "1",
  };
  const runAt = async (
    cwd: string,
    cmd: string[],
    extra: Record<string, string> = {},
  ) => {
    const said = await ending(cmd, {
      cwd,
      env: { ...env, ...extra },
      timeoutMs: 60_000,
    });
    return { exitCode: said.code, stdout: said.stdout, stderr: said.stderr };
  };
  const run = (cmd: string[], extra: Record<string, string> = {}) =>
    runAt(root, cmd, extra);
  const jj = async (...args: string[]) => {
    const result = await run(["jj", ...args]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const jjAt = async (cwd: string, ...args: string[]) => {
    const result = await runAt(cwd, ["jj", ...args]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  writeFileSync(
    join(root, "mise.toml"),
    `[tasks.push]\nrun = ${JSON.stringify(`bun ${SCRIPT}`)}\n`,
  );
  writeFileSync(join(root, "base.txt"), "base\n");
  await jj("git", "init", "--no-colocate");
  await jj("commit", "-m", "fixture base");
  await jj("bookmark", "create", "alpha", "-r", "@-");
  await jj("git", "init", "--no-colocate", remote);
  const bare = join(remote, ".jj/repo/store/git");
  await jj("git", "remote", "add", "origin", bare);
  if (pushInitially) await jj("git", "push", "-b", "alpha");
  const push = (flags: string[] = []) =>
    run(["mise", "run", "push", "--", ...flags]);
  const remoteHead = () =>
    jj("log", "--no-graph", "-r", "alpha@origin", "-T", "commit_id");
  return {
    dir,
    root,
    remote,
    bare,
    bin,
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
  test.concurrent(
    "first push creates alpha@origin and the second push is a no-op",
    async () => {
      const f = await fixture(false);
      const first = await f.push();
      expect(first.exitCode, first.stderr).toBe(0);
      expect(first.stdout).toContain("fixture base");
      const local = await f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      expect(await f.remoteHead()).toBe(local);
      const mirror = join(f.dir, "mirror");
      await f.jj("git", "clone", "--no-colocate", f.bare, mirror);
      expect(
        await f.jjAt(
          mirror,
          "log",
          "--no-graph",
          "-r",
          "alpha@origin",
          "-T",
          "commit_id",
        ),
      ).toBe(local);
      const second = await f.push();
      expect(second.exitCode, second.stderr).toBe(0);
      expect(second.stdout).toContain("nothing to push");
      expect(await f.remoteHead()).toBe(local);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "dry-run lists a new bookmark without creating it remotely",
    async () => {
      const f = await fixture(false);
      const result = await f.push(["--dry-run"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("fixture base");
      expect(await f.jj("bookmark", "list", "--all-remotes")).not.toContain(
        "@origin",
      );
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "unrelated jj failures remain loud and non-zero",
    async () => {
      const f = await fixture(false);
      await f.jj("git", "remote", "remove", "origin");
      const result = await f.push();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("fetching origin failed");
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "creates the bookmark even when another origin bookmark has all its commits",
    async () => {
      const f = await fixture(false);
      await f.jj("bookmark", "create", "other", "-r", "alpha");
      await f.jj("git", "push", "--remote", "origin", "-b", "other");
      const result = await f.push();
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("creating alpha@origin (no new commits)");
      expect(result.stdout).not.toContain("fixture base");
      expect(await f.remoteHead()).toBe(
        await f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id"),
      );
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "a listing failure is not treated as a missing remote bookmark",
    async () => {
      const f = await fixture(false);
      await f.jj("bookmark", "delete", "alpha");
      const result = await f.push();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("listing remote_bookmarks");
      expect(result.stderr).toContain("Revision `alpha` doesn't exist");
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "prints and pushes commits ahead of alpha@origin",
    async () => {
      const f = await fixture();
      writeFileSync(join(f.root, "ahead.txt"), "ahead\n");
      await f.jj("describe", "-m", "ahead commit");
      await f.jj("bookmark", "set", "alpha", "-r", "@");
      const r = await f.push();
      expect(r.exitCode, r.stderr).toBe(0);
      expect(r.stdout).toContain("ahead commit");
      const pushed = await f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      expect(r.stdout).toContain(`verified commit ${pushed} at alpha@origin`);
      expect(await f.remoteHead()).toBe(pushed);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "fails when jj reports no change and a fresh fetch shows the old commit",
    async () => {
      const f = await fixture();
      writeFileSync(join(f.root, "ahead.txt"), "ahead\n");
      await f.jj("describe", "-m", "ahead commit");
      await f.jj("bookmark", "set", "alpha", "-r", "@");
      const expected = await f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      const actual = await f.remoteHead();
      // Only this test needs jj to report "nothing changed": a sh stand-in that answers that one push and runs the real jj otherwise.
      await standIn(
        join(f.bin, "jj"),
        `#!/bin/sh\nif [ "$1" = git ] && [ "$2" = push ] && [ -e ${sh(f.pushNoopMarker)} ]; then\n  echo "Nothing changed"\n  exit 0\nfi\nexec ${sh(JJ ?? "jj")} "$@"\n`,
      );
      writeFileSync(f.pushNoopMarker, "");

      const result = await f.push();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`expected alpha=${expected}`);
      expect(result.stderr).toContain(`actual alpha@origin=${actual}`);
      expect(await f.remoteHead()).toBe(actual);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "nothing ahead is a successful no-op",
    async () => {
      const f = await fixture();
      const before = await f.remoteHead();
      const r = await f.push();
      expect(r.exitCode, r.stderr).toBe(0);
      expect(r.stdout).toContain("nothing to push");
      expect(await f.remoteHead()).toBe(before);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "refuses when alpha has diverged from alpha@origin",
    async () => {
      const f = await fixture();
      const mirror = join(f.dir, "mirror");
      await f.jj("git", "clone", "--no-colocate", f.bare, mirror);
      await f.jjAt(mirror, "bookmark", "track", "alpha@origin");
      await f.jjAt(mirror, "new", "alpha@origin");
      writeFileSync(join(mirror, "remote.txt"), "remote commit\n");
      await f.jjAt(mirror, "describe", "-m", "remote commit");
      await f.jjAt(mirror, "bookmark", "set", "alpha", "-r", "@");
      await f.jjAt(mirror, "git", "push", "-b", "alpha");
      const remoteExpected = await f.jjAt(
        mirror,
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      writeFileSync(join(f.root, "local.txt"), "local commit\n");
      await f.jj("describe", "-m", "local commit");
      await f.jj("bookmark", "set", "alpha", "-r", "@");
      const r = await f.push();
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("mise run pull");
      expect(await f.remoteHead()).toBe(remoteExpected);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "dry-run prints the list without pushing",
    async () => {
      const f = await fixture();
      writeFileSync(join(f.root, "ahead.txt"), "ahead\n");
      await f.jj("describe", "-m", "ahead commit");
      await f.jj("bookmark", "set", "alpha", "-r", "@");
      const before = await f.remoteHead();
      const r = await f.push(["--dry-run"]);
      expect(r.exitCode, r.stderr).toBe(0);
      expect(r.stdout).toContain("ahead commit");
      expect(await f.remoteHead()).toBe(before);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  test.concurrent(
    "refuses a conflicted alpha bookmark",
    async () => {
      const f = await fixture();
      const rev = await f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "commit_id",
      );
      // Build a conflicted descendant by merging two edits of the same file.
      await f.jj("new", rev);
      writeFileSync(join(f.root, "base.txt"), "left\n");
      await f.jj("describe", "-m", "left edit");
      const left = await f.jj(
        "log",
        "--no-graph",
        "-r",
        "@",
        "-T",
        "commit_id",
      );
      await f.jj("new", rev);
      writeFileSync(join(f.root, "base.txt"), "right\n");
      await f.jj("describe", "-m", "right edit");
      const right = await f.jj(
        "log",
        "--no-graph",
        "-r",
        "@",
        "-T",
        "commit_id",
      );
      await f.jj("new", left, right);
      await f.jj("bookmark", "set", "alpha", "-r", "@");
      const r = await f.push();
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("unresolved conflicts");
    },
    INTEGRATION_TIMEOUT_MS,
  );
});
