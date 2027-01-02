import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { pathToFileURL } from "node:url";
import { expect, test } from "bun:test";
import { lstatSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { treeBytes } from "#src/targets/tree.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";

test("worker sizing delivers intermediate counters and preserves allocated bytes", async () => {
  const root = tempRoot("reclaim-tree-progress-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  let expected = 0;
  for (let index = 0; index < 300; index++) {
    const path = join(root, String(index));
    writeFileSync(path, "allocated file");
    expected += lstatSync(path).blocks * 512;
  }
  expected += lstatSync(root).blocks * 512;
  const updates: { entries: number; bytes: number }[] = [];
  const result = await treeBytes(root, (entries, bytes) => {
    updates.push({ entries, bytes });
  });
  expect(result).toBe(expected);
  expect(updates.map((update) => update.entries)).toStrictEqual([
    128, 256, 301,
  ]);
  expect(updates[0]?.bytes).toBeLessThan(result);
  expect(updates.at(-1)?.bytes).toBe(result);
});

test("a file disappearing during a walk does not fail the scan", async () => {
  const root = tempRoot("reclaim-tree-vanish-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.gone`, { force: true });
  });
  // More than the 128 entries of one progress message, so the walk is still going.
  const paths = Array.from({ length: 300 }, (_, i) => join(root, String(i)));
  for (const path of paths) writeFileSync(path, "data");
  let removed = false;
  let truncated = false;
  const result = await treeBytes(
    root,
    () => {
      if (removed) return;
      removed = true;
      for (const path of paths) unlinkSync(path);
      writeFileSync(`${root}.gone`, "");
    },
    undefined,
    {
      workerUrl: pathToFileURL(
        join(
          REPO_ROOT,
          "tools/disk-reclaim/tests/fixtures/paused-tree-worker.ts",
        ),
      ),
      onTruncated: () => {
        truncated = true;
      },
    },
  );
  expect(result).toBeGreaterThanOrEqual(0);
  expect(truncated).toBe(true);
});

test("aborting a tree scan terminates its worker", async () => {
  const root = tempRoot("reclaim-tree-abort-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  for (let index = 0; index < 2000; index++)
    writeFileSync(join(root, String(index)), "allocated file");
  const controller = new AbortController();
  const result = await treeBytes(
    root,
    () => {
      controller.abort();
    },
    controller.signal,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(result).toBeInstanceOf(Error);
  expect(result instanceof Error ? result.message : "aborted").toContain(
    "aborted",
  );
});

test("tree scanner stops itself when heartbeat counters do not advance", async () => {
  const started = performance.now();
  const result = await treeBytes("fixture", undefined, undefined, {
    stallMs: 100,
    workerUrl: pathToFileURL(
      join(
        REPO_ROOT,
        "tools/disk-reclaim/tests/fixtures/stalled-tree-worker.ts",
      ),
    ),
  }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(result).toBeInstanceOf(Error);
  expect(result instanceof Error ? result.message : "no progress").toContain(
    "no progress",
  );
  expect(performance.now() - started).toBeLessThan(1000);
});

test("a progressing scan survives multiple inactivity windows", async () => {
  const started = performance.now();
  const result = await treeBytes("fixture", undefined, undefined, {
    stallMs: 80,
    timeoutMs: 60,
    workerUrl: pathToFileURL(
      join(
        REPO_ROOT,
        "tools/disk-reclaim/tests/fixtures/progressing-tree-worker.ts",
      ),
    ),
  }).then(
    (bytes) => bytes,
    (error: unknown) => error,
  );
  expect(result).toBe(123);
  expect(performance.now() - started).toBeGreaterThan(250);
});
