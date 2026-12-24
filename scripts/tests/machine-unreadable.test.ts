/**
 * One case per decision that changed because "could not look" is no longer "not there". Each makes a real
 * path unreadable with its mode; root ignores modes, so the cases are skipped for it.
 */
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeIndexDimension,
  isLiveDaemonRunning,
  listPrevGenerations,
  pathSizeBytes,
  resolveHome,
  snapshotDir,
} from "#root/ccc-swap.ts";
import { hasBuildProcess } from "#root/guest-capacity-recover.ts";
import { updateConfigLocal } from "#root/wsl-distro.ts";
import { managedDistrosFromConfig } from "#root/wsl-keepalive.ts";
import { loadMcpServers } from "#root/install-mcp.ts";
import { legacyPathUsers } from "#root/linux-brew.ts";
import {
  listProcesses,
  readLastAttemptMs,
  readLastCacheDropMs,
} from "#root/wsl-capacity-recover.ts";

const made: string[] = [];
const locked: string[] = [];

afterEach(async () => {
  await Promise.all(locked.splice(0).map((path) => chmod(path, 0o700)));
  await Promise.all(
    made.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

/** A folder holding `name` that nobody may list or search. */
async function sealed(
  name = "file",
): Promise<{ folder: string; inside: string }> {
  const root = await mkdtemp(join(tmpdir(), "unreadable-"));
  made.push(root);
  const folder = join(root, "sealed");
  const inside = join(folder, name);
  await mkdir(folder);
  await writeFile(inside, "x");
  await chmod(folder, 0);
  locked.push(folder);
  return { folder, inside };
}

describe.skipIf(process.getuid?.() === 0)("could not look", () => {
  test("ccc-swap does not take an unresolvable home under its own spelling", async () => {
    const { inside } = await sealed();
    expect(await resolveHome(inside)).toBeNull();
  });

  test("ccc-swap does not verify a live index it cannot snapshot", async () => {
    const { folder } = await sealed();
    expect((await snapshotDir(folder)).isErr()).toBe(true);
  });

  test("ccc-swap does not measure a copy it cannot read", async () => {
    const { inside } = await sealed();
    expect((await pathSizeBytes(inside)).isErr()).toBe(true);
  });

  test("ccc-swap does not call an unreadable index unindexed", async () => {
    const { inside } = await sealed();
    expect((await computeIndexDimension(inside)).isErr()).toBe(true);
  });

  test("ccc-swap does not report no generations for a folder it cannot list", async () => {
    const { folder } = await sealed();
    expect((await listPrevGenerations(join(folder, "db"))).isErr()).toBe(true);
  });

  test("ccc-swap does not relocate under a daemon socket it cannot see", async () => {
    const { folder } = await sealed();
    expect(await isLiveDaemonRunning(folder, {})).toBe(true);
  });

  test("install-mcp does not register nothing from a list it cannot read", async () => {
    const { inside } = await sealed(".mcp.json");
    expect((await loadMcpServers(inside)).isErr()).toBe(true);
  });

  test("linux-brew keeps the legacy links when HOME cannot be resolved", async () => {
    const { inside } = await sealed();
    const users = await legacyPathUsers(inside, 0, "/prefix", tmpdir());
    expect(users.join("\n")).toContain("cannot resolve");
  });

  test("guest recovery cleans nothing when it cannot list processes", async () => {
    const { folder } = await sealed();
    expect(await hasBuildProcess(folder)).toBe(true);
  });

  test("wsl-distro does not write over a config.local it cannot read", async () => {
    const { inside } = await sealed();
    const spec = {
      id: "d",
      aliases: ["a"],
      proxyJump: "h",
      distro: "d",
      user: "u",
      port: 22,
    };
    expect((await updateConfigLocal(inside, spec)).isErr()).toBe(true);
  });

  test("wsl-keepalive does not read an unreadable config.local as no distro", async () => {
    const { inside } = await sealed("config.local");
    expect(await managedDistrosFromConfig(inside)).toBeInstanceOf(Error);
  });

  test("capacity recovery sees that it could not look at processes", async () => {
    const { folder } = await sealed();
    expect((await listProcesses(folder)).unread).toHaveLength(1);
  });

  test("capacity recovery cools down on a stamp it cannot read", async () => {
    const { inside } = await sealed();
    expect(await readLastAttemptMs(inside)).toBeGreaterThan(0);
    expect(await readLastCacheDropMs(inside)).toBeGreaterThan(0);
  });
});

/** A home with one ccc project whose `name` under it nobody may read; returns the run of one verb. */
async function swapWithUnreadable(
  name: string,
  args: string[],
): Promise<{ code: number; text: string }> {
  const home = await mkdtemp(join(tmpdir(), "unreadable-swap-"));
  made.push(home);
  const project = join(home, "p", ".cocoindex_code");
  const settings = join(home, ".cocoindex_code", "global_settings.yml");
  await mkdir(project, { recursive: true });
  await mkdir(join(home, "p", ".cocoindex_code.prev-100"));
  await mkdir(join(home, ".cache", "ccc-shadow"), { recursive: true });
  await mkdir(join(home, ".cocoindex_code"));
  await writeFile(join(project, "settings.yml"), "");
  await writeFile(settings, "embedding:\n  model: old\n");
  const unreadable = join(home, name);
  await (name.endsWith("cocoindex.db")
    ? mkdir(unreadable)
    : writeFile(unreadable, "x"));
  locked.push(unreadable);
  await chmod(unreadable, 0);
  const child = Bun.spawn(
    [
      process.execPath,
      join(REPO_ROOT, "scripts/ccc-swap.ts"),
      ...args,
      "--home",
      home,
    ],
    { env: { PATH: process.env["PATH"] }, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { code, text: out + err };
}

describe.skipIf(process.getuid?.() === 0)("ccc-swap could not look", () => {
  test("discover does not pass an index it cannot open", async () => {
    const run = await swapWithUnreadable("p/.cocoindex_code/target_sqlite.db", [
      "discover",
    ]);
    expect(run.text).toContain("status=UNREADABLE");
    expect(run.code).toBe(1);
  });

  test("build does not start over a live index it cannot snapshot", async () => {
    // A directory artifact: its mode 0 keeps the walk out.
    const run = await swapWithUnreadable("p/.cocoindex_code/cocoindex.db", [
      "build",
      "--model",
      "new",
      "--yes",
      "--ccc-bin",
      "/bin/true",
    ]);
    expect(run.text).toContain("EACCES");
    expect(run.code).toBe(2);
  });

  test("rollback refuses a cutover marker it cannot read", async () => {
    const run = await swapWithUnreadable(".cache/ccc-shadow/cutover-100.json", [
      "rollback",
    ]);
    expect(run.text).toContain("EACCES");
    expect(run.code).toBe(2);
  });
});
