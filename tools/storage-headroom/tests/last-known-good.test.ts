import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  readSnapshot,
  snapshotFile,
  storeSnapshot,
} from "#src/last-known-good.ts";

const CONFIG = "/fixture/storage-headroom.toml";
let dir = "";

// Each test gets a private state dir (Bun caches os.homedir(), so HOME cannot redirect it in-process).
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lkg-state-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("last-known-good snapshot", () => {
  test("is absent until a validated config is stored", async () => {
    expect(await readSnapshot(CONFIG, dir)).toBeUndefined();
  });

  test("round-trips the text and the time it was first stored, with no temp file left", async () => {
    await storeSnapshot(CONFIG, "schema = 1\n", 1_000, dir);
    expect(await readSnapshot(CONFIG, dir)).toStrictEqual({
      path: CONFIG,
      savedAtMs: 1_000,
      toml: "schema = 1\n",
    });
    expect(
      readdirSync(dirname(snapshotFile(CONFIG, dir))).filter((n) =>
        n.endsWith(".tmp"),
      ),
    ).toStrictEqual([]);
  });

  test("an unchanged config is not rewritten; a changed one replaces it", async () => {
    await storeSnapshot(CONFIG, "schema = 1\n", 1_000, dir);
    const before = statSync(snapshotFile(CONFIG, dir)).mtimeMs;
    await storeSnapshot(CONFIG, "schema = 1\n", 2_000, dir);
    expect(statSync(snapshotFile(CONFIG, dir)).mtimeMs).toBe(before);
    expect((await readSnapshot(CONFIG, dir))?.savedAtMs).toBe(1_000);
    await storeSnapshot(CONFIG, "schema = 1\n# edit\n", 3_000, dir);
    expect(await readSnapshot(CONFIG, dir)).toMatchObject({
      savedAtMs: 3_000,
      toml: "schema = 1\n# edit\n",
    });
  });

  test("keeps one snapshot per config path", async () => {
    await storeSnapshot(CONFIG, "a", 1, dir);
    await storeSnapshot("/other/storage-headroom.toml", "b", 2, dir);
    expect((await readSnapshot(CONFIG, dir))?.toml).toBe("a");
  });

  test.each([
    ["not JSON", "{oops"],
    ["empty", ""],
    [
      "wrong schema",
      JSON.stringify({ schema: 2, path: CONFIG, saved_at_ms: 1, toml: "x" }),
    ],
    [
      "missing text",
      JSON.stringify({ schema: 1, path: CONFIG, saved_at_ms: 1 }),
    ],
    [
      "empty text",
      JSON.stringify({ schema: 1, path: CONFIG, saved_at_ms: 1, toml: "" }),
    ],
    [
      "another path",
      JSON.stringify({ schema: 1, path: "/x.toml", saved_at_ms: 1, toml: "x" }),
    ],
  ])("a corrupt file (%s) reads as none", async (_name, content) => {
    mkdirSync(dirname(snapshotFile(CONFIG, dir)), { recursive: true });
    writeFileSync(snapshotFile(CONFIG, dir), content);
    expect(await readSnapshot(CONFIG, dir)).toBeUndefined();
  });

  test("a store that cannot write leaves no temp file and does not throw", async () => {
    // The state dir's parent is a file, so the dir cannot be created.
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "not a dir");
    const inside = join(blocked, "state");
    await storeSnapshot(CONFIG, "schema = 1\n", 1, inside);
    expect(await readSnapshot(CONFIG, inside)).toBeUndefined();
    expect(readdirSync(dir)).toStrictEqual(["blocked"]);
  });
});
