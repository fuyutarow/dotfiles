// What a target cannot read is not treated as missing: it is never offered for deletion.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tempRoot } from "#tests/fixtures/temp.ts";
import { purgeCandidates } from "#src/targets/purge.ts";
import { createScratchTarget } from "#src/targets/scratch.ts";
import { createTmpfsTarget } from "#src/targets/tmpfs.ts";
import { createToolchainsTarget } from "#src/targets/toolchains.ts";
import { createWorkspacesTarget } from "#src/targets/workspaces.ts";

const roots: string[] = [];
const sealed: string[] = [];
afterEach(() => {
  for (const path of sealed.splice(0)) chmodSync(path, 0o700);
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = tempRoot("reclaim-unreadable-");
  roots.push(root);
  const procDir = join(root, "proc");
  mkdirSync(procDir);
  const context = {
    mode: "plan" as const,
    scanCacheDir: join(root, "scan-cache"),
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
    log: () => {},
  };
  return { root, context };
}
function file(path: string, content = "fixture"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
function seal(path: string, mode = 0o000): void {
  chmodSync(path, mode);
  sealed.push(path);
}

describe("unreadable is not absent", () => {
  test("a graveyard entry that cannot be inspected is kept", async () => {
    const { root } = fixture();
    const files = join(root, "Trash/files");
    file(join(files, "entry"));
    // Listable but not searchable: the name is seen, the entry cannot be inspected.
    seal(files, 0o600);
    const rows = await purgeCandidates({ XDG_DATA_HOME: root }, root);
    expect(rows.map((row) => row.verdict)).toStrictEqual(["KEEP"]);
    expect(rows[0]?.reason).toContain("EACCES");
  });

  test("a tmpfs entry that cannot be inspected asks", async () => {
    const { root, context } = fixture();
    const mount = join(root, "mount");
    file(join(mount, "build-abc123/x"));
    seal(mount, 0o600);
    const rows = await createTmpfsTarget({
      mounts: () => [{ path: mount, type: "tmpfs" }],
      statfs: () => ({
        type: 0x01021994n,
        files: 10n,
        ffree: 5n,
        blocks: 10n,
        bfree: 5n,
        bsize: 4096n,
      }),
      isOpen: () => false,
    }).plan(context);
    expect(
      rows.find((row) => row.path?.endsWith("abc123") === true)?.verdict,
    ).toBe("ASK");
  });

  test("a scratchpad whose workspace marker cannot be inspected asks", async () => {
    const { root, context } = fixture();
    const scratch = join(root, "claude-1000");
    const pad = join(
      scratch,
      "slug/123e4567-e89b-42d3-a456-426614174000/scratchpad",
    );
    mkdirSync(join(pad, "work/.jj"), { recursive: true });
    seal(join(pad, "work/.jj"));
    const rows = await createScratchTarget({
      bytes: () => Promise.resolve(0),
    }).plan({
      ...context,
      config: { ...context.config, scratch_roots: [scratch] },
    });
    expect(rows.map((row) => row.verdict)).toStrictEqual(["ASK"]);
    expect(rows[0]?.reason).toContain("cannot inspect");
  });

  test("toolchains are kept when a pin file cannot be read, or the default is unknown", async () => {
    const { root, context } = fixture();
    mkdirSync(join(root, ".rustup/toolchains/1.80"), { recursive: true });
    const projects = join(root, "projects");
    const pin = file(join(projects, "p/rust-toolchain"), "1.80");
    const plan = (name: string | undefined) =>
      createToolchainsTarget(
        () => root,
        {
          available: () => true,
          defaultToolchain: () => Promise.resolve(name),
        },
        () => Promise.resolve(1),
        { projects },
      ).plan(context);
    const reason = async (name: string | undefined) =>
      (await plan(name)).find((row) => row.path?.endsWith("1.80") === true)
        ?.reason;
    // No toolchain could be named as the default.
    const missing = new Map<string, string>().get("default");
    seal(pin);
    expect(await reason("stable")).toContain("pins not fully read");
    chmodSync(pin, 0o600);
    writeFileSync(pin, "nightly");
    expect(await reason(missing)).toContain("default rustup toolchain");
  });

  test("a VS Code server is not offered when pgrep fails for another reason than no match", async () => {
    const { root, context } = fixture();
    const servers = join(root, ".vscode-server/cli/servers");
    for (const [name, time] of [
      ["Stable-old", 1],
      ["Stable-new", 2],
    ] as const) {
      mkdirSync(join(servers, name), { recursive: true });
      utimesSync(join(servers, name), time, time);
    }
    const pgrep = file(join(root, "bin/pgrep"), "#!/bin/sh\nexit 2\n");
    chmodSync(pgrep, 0o755);
    const original = process.env["PATH"];
    process.env["PATH"] = `${dirname(pgrep)}:${original}`;
    using restore = new DisposableStack();
    restore.defer(() => {
      process.env["PATH"] = original;
    });
    const rows = await createToolchainsTarget(() => root, {
      available: () => false,
      defaultToolchain: () => Promise.resolve("stable"),
    }).plan(context);
    expect(rows).toStrictEqual([]);
  });

  test("a workspace whose directory cannot be inspected is not forgotten", async () => {
    const { root, context } = fixture();
    const locked = join(root, "locked");
    mkdirSync(join(locked, "ws"), { recursive: true });
    seal(locked);
    const rows = await createWorkspacesTarget({
      discover: () => ({ stores: [join(root, "store")], workspaces: [] }),
      list: () => ({
        listed: [{ name: "ws", root: join(locked, "ws") }],
        error: null,
        store: join(root, "store"),
      }),
      runProtection: () => Promise.resolve(null),
    }).plan(context);
    expect(rows.map((row) => row.verdict)).toStrictEqual(["ASK"]);
    expect(rows[0]?.action.argv).not.toContain("forget");
  });
});
