/**
 * One case per decision that changed because "could not look" is no longer "not there". Each makes a real
 * path unreadable with its mode; root ignores modes, so the cases are skipped for it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
