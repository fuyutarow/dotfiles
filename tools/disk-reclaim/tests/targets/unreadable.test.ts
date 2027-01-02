// What a target cannot read is not treated as missing: it is never offered for deletion.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempRoot } from "#tests/fixtures/temp.ts";
import { createTmpfsTarget } from "#src/targets/tmpfs.ts";

const roots: string[] = [];
const sealed: string[] = [];
afterEach(() => {
  // executable-ok: restores sealed folders so that they can be removed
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
      regenerable_ignored: [],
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
});
