// Each case is a decision that once read "could not look" as "not there".
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "#src/engine.ts";
import { freeGraveyard } from "#src/free.ts";
import { processBusy } from "#src/lib/busy.ts";
import { ripBurialTime } from "#src/lib/graveyards.ts";
import { protectedReason } from "#src/lib/protected.ts";
import { directoryProtection } from "#src/lib/remove-tree.ts";
import { statTranscript } from "#src/liveness/facts.ts";
import { hasForegroundWaiter } from "#src/receipt.ts";
import { recoverGraveyard } from "#src/recover.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "unreadable-"));
  made.push(dir);
  return dir;
};
/** A link to itself: looking through it fails with ELOOP, which is not absence. */
const loop = (dir = temp(), name = "loop"): string => {
  const path = join(dir, name);
  mkdirSync(dir, { recursive: true });
  symlinkSync(path, path);
  return path;
};
const protection = (home: string, path: string, repoRoots: string[] = []) =>
  protectedReason(path, {
    home,
    repoRoots,
    brewPrefix: null,
    processes: { openPaths: () => ({ open: [], unknown: [] }) },
  });

test("a pgrep that cannot be started counts as busy; a missing one does not", () => {
  // A file without the execute bit cannot be started: EACCES, not ENOENT.
  const file = join(temp(), "pgrep");
  writeFileSync(file, "");
  expect(processBusy("uv", () => Bun.spawnSync([file]))).toBe(true);
  expect(processBusy("uv", () => Bun.spawnSync([`${file}-none`]))).toBe(false);
});

test("an unreadable burial record gives no ctime estimate", async () => {
  const root = temp();
  mkdirSync(join(root, "top"));
  expect(await ripBurialTime(root, join(root, "top"))).toBeNumber();
  mkdirSync(join(root, ".record"));
  expect(await ripBurialTime(root, join(root, "top"))).toBeUndefined();
});

test("waiters that cannot be read count as waiting", async () => {
  expect(await hasForegroundWaiter(temp())).toBe(false);
  expect(await hasForegroundWaiter(loop())).toBe(true);
});

test("protection is kept when a list of protected roots cannot be read", async () => {
  const path = join(temp(), "scratch");
  expect(await protection(temp(), path)).toBeNull();
  const home = temp();
  loop(join(home, ".local"), "bin");
  expect(await protection(home, path)).toStartWith(
    "tool bin links are unknown",
  );
  expect(await protection(temp(), path, [`${loop()}/x*`])).toStartWith(
    "repo roots are unknown",
  );
  expect(await protection(temp(), loop())).toStartWith(
    "cannot look for a Rust target",
  );
});

test("a Homebrew that fails to answer protects instead of naming no prefix", async () => {
  const bin = temp();
  writeFileSync(join(bin, "brew"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "brew"), 0o755);
  const source = `import { protectedReason } from "#src/lib/protected.ts";
    process.stdout.write(String(await protectedReason(${JSON.stringify(join(bin, "x"))}, { home: ${JSON.stringify(temp())} })));`;
  const child = Bun.spawn([process.execPath, "-e", source], {
    cwd: join(REPO_ROOT, "tools/disk-reclaim"),
    env: { ...process.env, PATH: bin },
    stdout: "pipe",
  });
  expect(await child.stdout.text()).toStartWith("Homebrew prefix is unknown");
});

test("an unreadable transcript is not an absent one", () => {
  expect(statTranscript(join(temp(), "none"))).toStrictEqual({
    ok: true,
    value: { exists: false },
  });
  expect(statTranscript(join(loop(), "t")).ok).toBe(false);
});

test("an unreadable graveyard is not an empty one", async () => {
  const env = { RIP_GRAVEYARD: loop(), HOME: temp() };
  const state = temp();
  const { config } = loadConfig();
  expect(config).not.toBeNull();
  if (config === null) return;
  const freed = await freeGraveyard("1KiB", { config, env, state });
  expect(freed.outcome).toBe("failed");
  const recovered = await recoverGraveyard("1KiB", { config, env, state });
  expect(recovered.outcome).toBe("unknown");
});

test("a store marker that cannot be looked at keeps the folder", async () => {
  const dir = temp();
  expect(await directoryProtection(dir)).toBeNull();
  loop(dir, ".git");
  loop(dir, ".jj");
  expect(await directoryProtection(dir)).toStartWith(
    "cannot inspect repo store",
  );
});
