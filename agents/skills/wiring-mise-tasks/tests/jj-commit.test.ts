import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import {
  jjCandidate,
  jjChanged,
  jjContent,
  type JjPrecommit,
} from "#scripts/jj-precommit.ts";

// Each case builds real jj repositories and runs the gated commit in them.
setDefaultTimeout(60_000);
const SCRIPT = fileURLToPath(import.meta.resolve("#scripts/jj-commit.ts"));
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jj-commit-test-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  const bin = join(dir, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  // Where `agx ws add` puts a repository's workspaces: <repo>.ws/ws_<slug>.
  mkdirSync(join(dir, "repo.ws"));
  const binaries = [
    ["bun", process.execPath],
    ["jj", Bun.which("jj")],
    ["mise", Bun.which("mise")],
  ] satisfies [string, string | null][];
  for (const [name, binary] of binaries) {
    expect(binary, `${name} is required for J1 integration tests`).toBeTruthy();
    if (binary !== null) symlinkSync(binary, join(bin, name));
  }
  const marker = join(dir, "git-called");
  writeFileSync(marker, "");
  await standIn(
    join(bin, "git"),
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(marker)}, "git called\\n"); process.exit(1);\n`,
  );
  const config = join(dir, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "J1 test"\nemail = "j1@example.invalid"\n[signing]\nbehavior = "drop"\n',
  );
  const env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    JJ_CONFIG: config,
    PATH: `${bin}:/usr/bin:/bin`,
    MISE_TRUSTED_CONFIG_PATHS: root,
    MISE_GLOBAL_CONFIG_FILE: join(dir, "no-global.toml"),
    MISE_STATE_DIR: join(dir, "mise-state"),
    MISE_USE_TOML: "1",
    MISE_YES: "1",
    PRECOMMIT_VCS: undefined,
    PRECOMMIT_PATHS_FILE: undefined,
    PRECOMMIT_REV: undefined,
    PRECOMMIT_BASE: undefined,
  };
  const run = (cmd: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync(cmd, {
      cwd: root,
      env: { ...env, ...extra },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
  const jj = (...args: string[]) => {
    const r = run(["jj", ...args]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString().trim();
  };
  const recorder = join(dir, "hook.ts");
  const receipt = join(dir, "receipt.json");
  writeFileSync(
    recorder,
    `
import { readFileSync, writeFileSync } from "node:fs";
const { PRECOMMIT_VCS: vcs, PRECOMMIT_PATHS_FILE: file, PRECOMMIT_REV: rev, PRECOMMIT_BASE: base } = process.env;
writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({vcs, file, rev, base, paths: readFileSync(file, "utf8")}));
if (process.env.CHANGE_SELECTED) writeFileSync("selected.txt", "changed during gate\\n");
process.exit(Number(process.env.FAIL_HOOK ?? "0"));
`,
  );
  writeFileSync(
    join(root, "mise.toml"),
    `[tasks.commit]\nrun = ${JSON.stringify(`bun ${SCRIPT}`)}\n[tasks."hook:pre-commit"]\nrun = ${JSON.stringify(`bun ${recorder}`)}\n`,
  );
  writeFileSync(join(root, "selected.txt"), "base selected\n");
  writeFileSync(join(root, "other.txt"), "base other\n");
  jj("git", "init", "--no-colocate");
  jj("commit", "-m", "fixture base");
  const base = jj("log", "--no-graph", "-r", "@-", "-T", "commit_id");
  const commit = (
    paths: string[],
    flags: string[] = [],
    extra: Record<string, string> = {},
  ) =>
    run(
      [
        "mise",
        "run",
        "commit",
        "--",
        "-m",
        "J1 selected commit",
        ...flags,
        "--",
        ...paths,
      ],
      extra,
    );
  return { dir, root, bin, marker, receipt, run, jj, base, commit, env };
}

const blankReceipt = { vcs: "", file: "", rev: "", base: "", paths: "" };

function recorded(f: Awaited<ReturnType<typeof fixture>>) {
  // The receipt must decode as this shape; a mismatch throws a ZodError and fails the test.
  return Bun.file(f.receipt)
    .text()
    .then((text) => {
      const parsed = jsonOf(
        z.object({
          vcs: z.string(),
          file: z.string(),
          rev: z.string(),
          base: z.string(),
          paths: z.string(),
        }),
      ).safeParse(text);
      // An undecodable receipt fails the test on the first expectation below; the blank receipt
      // only keeps the types of the callers, it is never compared as a real value.
      expect(parsed.success, "receipt must decode").toBe(true);
      return parsed.data ?? blankReceipt;
    });
}

describe("jj gated commit (J1)", () => {
  test("agx workspace allows a diagnostic bookmark and refuses alpha", async () => {
    const f = await fixture();
    const worker = join(f.dir, "repo.ws", "ws_agx-test");
    f.jj("bookmark", "set", "alpha", "-r", "@-");
    f.jj("workspace", "add", "--name", "ws_agx-test", "-r", "alpha", worker);
    writeFileSync(join(worker, "selected.txt"), "worker edit\n");
    const runWorkerCommit = (bookmark?: string) =>
      Bun.spawnSync(
        [
          "mise",
          "run",
          "commit",
          "--",
          "-m",
          "worker commit",
          ...(bookmark !== undefined ? ["--bookmark", bookmark] : []),
          "--",
          "selected.txt",
        ],
        {
          cwd: worker,
          env: {
            ...f.env,
            MISE_TRUSTED_CONFIG_PATHS: worker,
            PATH: `${f.bin}:/usr/bin:/bin`,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      );
    writeFileSync(join(worker, "selected.txt"), "diagnostic edit\n");
    const diagnostic = runWorkerCommit("diag/x");
    expect(diagnostic.exitCode, diagnostic.stderr.toString()).toBe(0);
    expect(
      f.jj(
        "log",
        "--no-graph",
        "-r",
        "diag/x",
        "-T",
        "description.first_line()",
      ),
    ).toBe("worker commit");
    writeFileSync(join(worker, "selected.txt"), "trunk edit\n");
    const trunk = runWorkerCommit("alpha");
    expect(trunk.exitCode).toBe(1);
    expect(trunk.stderr.toString()).toContain("publishing task");
    expect(
      f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha",
        "-T",
        "description.first_line()",
      ),
    ).toBe("fixture base");
    expect(existsSync(f.receipt)).toBe(true);
  });

  test("only <repo>.ws/ws_<slug> is an agx workspace: a sibling workspace commits to alpha", async () => {
    const f = await fixture();
    f.jj("bookmark", "set", "alpha", "-r", "@-");
    // Each has one half of the agx shape, so neither may be refused.
    for (const [name, parts] of [
      ["ws_elsewhere", ["ws_elsewhere"]],
      ["plain", ["repo.ws", "plain"]],
      ["repo-arm-retired", ["repo-arm-retired"]],
    ] satisfies [string, string[]][]) {
      const other = join(f.dir, ...parts);
      f.jj("workspace", "add", "--name", name, "-r", "alpha", other);
      writeFileSync(join(other, "selected.txt"), `${name} edit\n`);
      const result = Bun.spawnSync(
        ["mise", "run", "commit", "--", "-m", name, "--", "selected.txt"],
        {
          cwd: other,
          env: {
            ...f.env,
            MISE_TRUSTED_CONFIG_PATHS: other,
            PATH: `${f.bin}:/usr/bin:/bin`,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(
        f.jj(
          "log",
          "--no-graph",
          "-r",
          "alpha",
          "-T",
          "description.first_line()",
        ),
      ).toBe(name);
    }
  });

  test("agx workspace without an explicit bookmark names both target options", async () => {
    const f = await fixture();
    const worker = join(f.dir, "repo.ws", "ws_agx-test");
    f.jj("bookmark", "set", "alpha", "-r", "@-");
    f.jj("workspace", "add", "--name", "ws_agx-test", "-r", "alpha", worker);
    writeFileSync(join(worker, "selected.txt"), "worker edit\n");
    const result = Bun.spawnSync(
      ["mise", "run", "commit", "--", "-m", "worker", "--", "selected.txt"],
      {
        cwd: worker,
        env: {
          ...f.env,
          MISE_TRUSTED_CONFIG_PATHS: worker,
          PATH: `${f.bin}:/usr/bin:/bin`,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("--bookmark <name>");
    expect(result.stderr.toString()).toContain("BOOKMARK");
    expect(result.stderr.toString()).toContain("publishing task");
  });

  test("unrelated missing and stale workspaces do not block a default commit", async () => {
    const f = await fixture();
    const missing = join(f.dir, "missing-workspace");
    const stale = join(f.dir, "stale-workspace");
    f.jj("workspace", "add", "--name", "missing-workspace", "-r", "@", missing);
    f.jj("workspace", "add", "--name", "stale-workspace", "-r", "@", stale);
    rmSync(missing, { recursive: true, force: true });

    writeFileSync(join(stale, "selected.txt"), "stale workspace edit\n");
    const staleStatus = Bun.spawnSync(["jj", "status"], {
      cwd: stale,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expect(staleStatus.exitCode, staleStatus.stderr.toString()).toBe(0);
    const staleRevision = Bun.spawnSync(
      ["jj", "log", "--no-graph", "-r", "@", "-T", "commit_id"],
      {
        cwd: stale,
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expect(staleRevision.exitCode, staleRevision.stderr.toString()).toBe(0);
    f.jj(
      "restore",
      "--from",
      f.base,
      "--into",
      staleRevision.stdout.toString().trim(),
      "selected.txt",
    );

    writeFileSync(join(f.root, "selected.txt"), "default workspace edit\n");
    const result = f.commit(["selected.txt"]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const warningLines = result.stderr
      .toString()
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("jj-commit: warning:"));
    expect(warningLines.length).toBeLessThanOrEqual(1);
    expect(
      warningLines.map((line) => [
        line.includes("missing-workspace"),
        line.includes("stale-workspace"),
      ]),
    ).toStrictEqual(warningLines.length === 1 ? [[true, true]] : []);
  });

  test("a stale committing workspace still fails with the snapshot error", async () => {
    const f = await fixture();
    const stale = join(f.dir, "repo.ws", "ws_stale-test");
    f.jj("workspace", "add", "--name", "stale-test", "-r", "@", stale);
    writeFileSync(join(stale, "selected.txt"), "stale workspace edit\n");
    const staleStatus = Bun.spawnSync(["jj", "status"], {
      cwd: stale,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expect(staleStatus.exitCode, staleStatus.stderr.toString()).toBe(0);
    const staleRevision = Bun.spawnSync(
      ["jj", "log", "--no-graph", "-r", "@", "-T", "commit_id"],
      {
        cwd: stale,
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expect(staleRevision.exitCode, staleRevision.stderr.toString()).toBe(0);
    f.jj(
      "restore",
      "--from",
      f.base,
      "--into",
      staleRevision.stdout.toString().trim(),
      "selected.txt",
    );

    const result = Bun.spawnSync(
      [
        "mise",
        "run",
        "commit",
        "--",
        "-m",
        "stale workspace commit",
        "--bookmark",
        "diag/stale",
        "--",
        "selected.txt",
      ],
      {
        cwd: stale,
        env: {
          ...f.env,
          MISE_TRUSTED_CONFIG_PATHS: stale,
          PATH: `${f.bin}:/usr/bin:/bin`,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expect(result.exitCode, result.stderr.toString()).not.toBe(0);
    expect(result.stderr.toString()).toContain("snapshot failed");
    expect(result.stderr.toString()).toContain("The working copy is stale");
  });

  test("passes the snapshot interface and preserves selected paths exactly", async () => {
    const f = await fixture();
    mkdirSync(join(f.root, "notes"));
    writeFileSync(join(f.root, "notes", "a space.txt"), "new\n");
    writeFileSync(join(f.root, "selected.txt"), "selected edit\n");
    const paths = ["notes/a space.txt", "selected.txt", "notes/a space.txt"];
    const r = f.commit(paths);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const receipt = await recorded(f);
    expect(receipt.vcs).toBe("jj");
    expect(receipt.paths).toBe(`${paths.join("\0")}\0`);
    expect(receipt.rev).toMatch(/^[a-f0-9]{40}$/u);
    expect(receipt.base).toBe(f.base);
    expect(f.jj("file", "show", "-r", receipt.rev, "--", "selected.txt")).toBe(
      "selected edit",
    );
    expect(existsSync(receipt.file)).toBe(false);
  });

  test("a failed hook creates no commit and does not move alpha", async () => {
    const f = await fixture();
    f.jj("bookmark", "set", "alpha", "-r", "@-");
    writeFileSync(join(f.root, "selected.txt"), "edit\n");
    const r = f.commit(["selected.txt"], [], { FAIL_HOOK: "7" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("nothing committed");
    expect(f.jj("log", "--no-graph", "-r", "@-", "-T", "commit_id")).toBe(
      f.base,
    );
    expect(f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id")).toBe(
      f.base,
    );
    expect(
      f.jj("log", "--no-graph", "-r", "@", "-T", "description.first_line()"),
    ).toBe("");
    expect(existsSync((await recorded(f)).file)).toBe(false);
  });

  test("records only selected paths and leaves other dirty paths in @", async () => {
    const f = await fixture();
    writeFileSync(join(f.root, "selected.txt"), "selected edit\n");
    writeFileSync(join(f.root, "other.txt"), "other dirty\n");
    writeFileSync(join(f.root, "unselected.txt"), "unselected addition\n");
    const r = f.commit(["selected.txt"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(f.jj("diff", "-r", "@-", "--name-only")).toBe("selected.txt");
    expect(f.jj("diff", "-r", "@", "--name-only").split("\n")).toStrictEqual([
      "other.txt",
      "unselected.txt",
    ]);
    expect(f.jj("file", "show", "-r", "@-", "--", "other.txt")).toBe(
      "base other",
    );
    expect(f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id")).toBe(
      f.jj("log", "--no-graph", "-r", "@-", "-T", "commit_id"),
    );
  });

  test("NO-GIT PROOF: no index and a failing marker git on PATH", async () => {
    const f = await fixture();
    expect(existsSync(join(f.root, ".git"))).toBe(false);
    expect(existsSync(join(f.root, ".jj/repo/store/git/index"))).toBe(false);
    writeFileSync(join(f.root, "selected.txt"), "no git needed\n");
    const r = f.commit(["selected.txt"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(f.marker, "utf8")).toBe("");
  });

  test("--push lands alpha on a temporary bare remote through jj git push", async () => {
    const f = await fixture();
    const remote = join(f.dir, "remote");
    f.jj("git", "init", "--no-colocate", remote);
    const bare = join(remote, ".jj/repo/store/git");
    expect(readFileSync(join(bare, "config"), "utf8")).toContain("bare = true");
    f.jj("git", "remote", "add", "origin", bare);
    // This jj build uses Git's subprocess transport for push/clone. Only this transport test
    // exposes the real binary; the separate NO-GIT proof keeps the failing marker in place.
    const transport = Bun.which("git");
    expect(transport).not.toBeNull();
    rmSync(join(f.bin, "git"));
    if (transport !== null) symlinkSync(transport, join(f.bin, "git"));
    writeFileSync(join(f.root, "selected.txt"), "pushed\n");
    const r = f.commit(["selected.txt"], ["--push"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    f.jj("git", "clone", "--no-colocate", bare, join(f.dir, "mirror"));
    expect(
      f.jj(
        "-R",
        join(f.dir, "mirror"),
        "log",
        "--no-graph",
        "-r",
        "alpha@origin",
        "-T",
        "commit_id",
      ),
    ).toBe(f.jj("log", "--no-graph", "-r", "alpha", "-T", "commit_id"));
    expect(readFileSync(f.marker, "utf8")).toBe("");
  });

  test("--push rebases and retries when a competing writer moves alpha after fetch", async () => {
    const f = await fixture();
    const remote = join(f.dir, "remote");
    f.jj("git", "init", "--no-colocate", remote);
    const bare = join(remote, ".jj/repo/store/git");
    f.jj("git", "remote", "add", "origin", bare);
    const transport = Bun.which("git");
    expect(transport).not.toBeNull();
    rmSync(join(f.bin, "git"));
    if (transport !== null) symlinkSync(transport, join(f.bin, "git"));
    f.jj("bookmark", "set", "alpha", "-r", "@-");
    f.jj("git", "push", "--bookmark", "alpha", "--remote", "origin");
    f.jj("bookmark", "track", "alpha@origin");
    const rival = join(f.dir, "rival");
    f.jj("git", "clone", "--no-colocate", bare, rival);
    const rivalEnv = {
      ...process.env,
      HOME: f.dir,
      XDG_CONFIG_HOME: join(f.dir, "config"),
      JJ_CONFIG: join(f.dir, "jj.toml"),
      PATH: `${f.bin}:/usr/bin:/bin`,
    };
    const rivalJj = (...args: string[]) => {
      const r = Bun.spawnSync(["jj", "-R", rival, ...args], {
        cwd: rival,
        env: rivalEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      return r.stdout.toString().trim();
    };
    rivalJj("bookmark", "track", "alpha@origin");
    rivalJj("new", "alpha@origin");
    writeFileSync(join(rival, "competitor.txt"), "other writer\n");
    rivalJj("commit", "-m", "competing writer");
    rivalJj("bookmark", "set", "alpha", "-r", "@-");
    const competitor = rivalJj(
      "log",
      "--no-graph",
      "-r",
      "alpha",
      "-T",
      "commit_id",
    );

    // Move alpha after commit but immediately before this process's first fetch. The marker keeps
    // the rival's own transport invocation from recursively triggering another rival push.
    const pushed = join(f.dir, "rival-pushed");
    const jjBin = Bun.which("jj") ?? "jj";
    const gitTransport = transport ?? "git";
    rmSync(join(f.bin, "git"));
    await standIn(
      join(f.bin, "git"),
      `#!${process.execPath}\nimport { existsSync, writeFileSync } from "node:fs"; import { spawnSync } from "node:child_process"; const marker=${JSON.stringify(pushed)}; if (!existsSync(marker) && process.argv.includes("fetch")) { writeFileSync(marker, "1"); const p=spawnSync(${JSON.stringify(jjBin)}, ["-R", ${JSON.stringify(rival)}, "git", "push", "--bookmark", "alpha", "--remote", "origin"], { cwd:${JSON.stringify(rival)}, env:process.env, stdio:"inherit" }); if (p.status !== 0) process.exit(p.status ?? 1); } const r=spawnSync(${JSON.stringify(gitTransport)}, process.argv.slice(2), { stdio:"inherit" }); process.exit(r.status ?? 1);\n`,
    );
    writeFileSync(join(f.root, "selected.txt"), "local writer\n");
    const r = f.commit(["selected.txt"], ["--push"]);
    expect(r.exitCode, `${r.stdout.toString()}\n${r.stderr.toString()}`).toBe(
      0,
    );
    expect(r.stderr.toString()).toContain("push race with competing commit");
    f.jj("git", "fetch", "--remote", "origin");
    const remoteHead = f.jj(
      "log",
      "--no-graph",
      "-r",
      "alpha@origin",
      "-T",
      "commit_id",
    );
    expect(remoteHead).not.toBe(competitor);
    expect(
      f.jj(
        "log",
        "--no-graph",
        "-r",
        "alpha@origin",
        "-T",
        "description.first_line()",
      ),
    ).toContain("J1 selected commit");
    expect(
      f.jj("log", "--no-graph", "-r", "alpha@origin-", "-T", "commit_id"),
    ).toBe(competitor);
  }, 30_000);

  test("literal directories, newlines, deletion and fileset metacharacters stay in scope", async () => {
    const f = await fixture();
    mkdirSync(join(f.root, "notes"));
    for (const name of ["literal*.txt", "line\nbreak.txt"])
      writeFileSync(join(f.root, "notes", name), "new\n");
    rmSync(join(f.root, "selected.txt"));
    writeFileSync(join(f.root, "other.txt"), "dirty\n");
    const r = f.commit(["notes/", "selected.txt"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect((await recorded(f)).paths).toBe("notes/\0selected.txt\0");
    expect(f.jj("diff", "-r", "@", "--name-only")).toBe("other.txt");
    expect(f.jj("file", "list", "-r", "@-", "-T", 'path ++ "\\0"')).toContain(
      "notes/line\nbreak.txt\0",
    );
  });

  test("invalid or empty selections fail before running the hook", async () => {
    for (const path of ["../outside", "/absolute", ".jj/repo", "missing.txt"]) {
      const f = await fixture();
      writeFileSync(join(f.root, "selected.txt"), "edit\n");
      expect(f.commit([path]).exitCode).toBe(2);
      expect(f.commit(["selected.txt", path]).exitCode).toBe(2);
      expect(existsSync(f.receipt)).toBe(false);
      expect(f.jj("log", "--no-graph", "-r", "@-", "-T", "commit_id")).toBe(
        f.base,
      );
    }
  });

  test("selected content rewritten by the hook is refused", async () => {
    const f = await fixture();
    writeFileSync(join(f.root, "selected.txt"), "before gate\n");
    const r = f.commit(["selected.txt"], [], { CHANGE_SELECTED: "1" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("changed during hook:pre-commit");
    expect(f.jj("log", "--no-graph", "-r", "@-", "-T", "commit_id")).toBe(
      f.base,
    );
  });

  test("candidate consumers read selected snapshot bytes and base bytes for other files", async () => {
    const f = await fixture();
    writeFileSync(join(f.root, "selected.txt"), "snapshotted\n");
    writeFileSync(join(f.root, "other.txt"), "unselected WIP\n");
    f.jj("status");
    const context: JjPrecommit = {
      root: f.root,
      base: f.base,
      rev: f.jj("log", "--no-graph", "-r", "@", "-T", "commit_id"),
      paths: ["selected.txt"],
    };
    writeFileSync(join(f.root, "selected.txt"), "later worktree bytes\n");
    expect(await jjChanged(context)).toStrictEqual(["selected.txt"]);
    expect((await jjContent(context, "selected.txt")).toString()).toBe(
      "snapshotted\n",
    );
    const view = await jjCandidate(context);
    expect(view.get("selected.txt")).toBe(context.rev);
    expect(view.get("other.txt")).toBe(context.base);
    expect(
      (await jjContent(context, "other.txt", view.get("other.txt"))).toString(),
    ).toBe("base other\n");
  });
});
