import { createRipExpiryTarget } from "#src/targets/rip-expire.ts";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  utimesSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempRoot as allocateTempRoot } from "#tests/fixtures/temp.ts";
import { countEntries } from "#src/lib/purge-progress.ts";
import type { Context } from "#src/targets/index.ts";

const roots: string[] = [];
function restoreDirectories(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return;
  // executable-ok: a folder (checked above), restored so that it can be removed
  chmodSync(path, stat.mode | 0o700);
  for (const name of readdirSync(path)) restoreDirectories(join(path, name));
}
const tempRoot = (prefix: string) => {
  const root = allocateTempRoot(prefix);
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) {
    restoreDirectories(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("blind rip expiry purges old rip entries only and leaves XDG Trash owner-only", async () => {
  const root = tempRoot("disk-reclaim-blind-rip-expiry-");
  const grave = join(root, "grave");
  const xdg = join(root, "xdg");
  const oldRip = join(grave, "old-rip-entry");
  const oldTrash = join(xdg, "Trash/files/old-trash-entry");
  mkdirSync(oldRip, { recursive: true });
  mkdirSync(oldTrash, { recursive: true });
  writeFileSync(join(oldRip, "data"), "rip fixture");
  writeFileSync(join(oldTrash, "data"), "trash fixture");
  const old =
    Temporal.Now.instant().subtract({ hours: 48 }).epochMilliseconds / 1000;
  utimesSync(oldRip, old, old);
  utimesSync(oldTrash, old, old);
  writeFileSync(
    join(grave, ".record"),
    `${Temporal.Instant.fromEpochMilliseconds(old * 1000).toString()}\t/original\t${oldRip}\n`,
  );

  const expiry = createRipExpiryTarget();
  const candidates = await expiry.candidates(
    {
      HOME: join(root, "home"),
      RIP_GRAVEYARD: grave,
      XDG_DATA_HOME: xdg,
    },
    join(root, "home"),
    {
      config: { graveyard_min_age_hours: 24 },
    },
  );

  expect(expiry.target.tier).toBe("blind");
  const expired = candidates.find((candidate) => candidate.path === oldRip);
  expect(expired?.verdict).toBe("RECLAIM");
  expect(candidates.map((candidate) => candidate.path)).not.toContain(oldTrash);

  const procDir = join(root, "proc");
  mkdirSync(procDir);
  const logs: string[] = [];
  const ctx: Context = {
    mode: "run",
    procDir,
    config: {
      repo_roots: [],
      repos: [],
      regenerable_ignored: [],
      ignore_unreadable_procs: [],
    },
    log: (line) => {
      logs.push(line);
    },
  };
  await expiry.candidates({ RIP_GRAVEYARD: grave }, root, {
    context: ctx,
  });
  const result =
    expired === undefined
      ? { ok: false, bytes_freed: null, error: "missing fixture candidate" }
      : await expiry.target.act(expired, ctx);
  expect(result.ok).toBe(true);
  expect(existsSync(oldRip)).toBe(false);
  expect(existsSync(oldTrash)).toBe(true);
  expect(logs.some((line) => line.includes("entries removed"))).toBe(true);
});

{
  test(`unrecorded entry expires on its ctime estimate, reported as estimated (\${scenario})`, async () => {
    const root = tempRoot("disk-reclaim-ctime-old-");
    const grave = join(root, "grave");
    const payload = join(grave, "unrecorded");
    mkdirSync(payload, { recursive: true });
    writeFileSync(join(payload, "data"), "unrecorded");
    const candidates = await createRipExpiryTarget().candidates(
      {
        RIP_GRAVEYARD: grave,
        USER: "fixture",
        XDG_DATA_HOME: join(root, "xdg"),
      },
      root,
      {
        config: { graveyard_min_age_hours: 24 },
        // Its ctime was set at creation, so judging 72 hours later sees an old estimate.
        now: Temporal.Now.instant().add({ hours: 72 }).epochMilliseconds,
      },
    );
    const row = candidates.find((item) => item.path === payload);
    expect(row?.verdict).toBe("RECLAIM");
    expect(row?.reason).toMatch(
      /^older than .*; burial time estimated from ctime$/u,
    );
  });
}

test("purge progress counts nested entries and symlinks without following links", async () => {
  const root = tempRoot("disk-reclaim-count-");
  mkdirSync(join(root, "a", "b"), { recursive: true });
  writeFileSync(join(root, "a", "b", "f"), "x");
  symlinkSync("/", join(root, "loop"));
  expect(await countEntries(root)).toBe(4);
  expect(await countEntries(join(root, "missing"))).toBe(0);
});
