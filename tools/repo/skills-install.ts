import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import {
  entryExists,
  fileFailure,
  type FileFailure,
} from "@dotfiles/shared/src/files.ts";
import {
  parseSkillLock,
  readToolLock,
  skillCliArgs,
  toolLockPath,
  type SkillLock,
  type SkillLockRefused,
} from "#root/skills-declaration.ts";

export const FETCH_TIMEOUT_MS = 600_000;

/** The lock could not be read or rewritten while removing skills installed by mistake. */
export class StowawayRemovalRefused extends TaggedError(
  "StowawayRemovalRefused",
)<{ message: string }> {}

export async function targetSkillNames(
  home: string,
): Promise<Result<Set<string>, FileFailure>> {
  const names = new Set<string>();
  for (const root of [
    resolve(home, ".agents/skills"),
    resolve(home, ".claude/skills"),
  ]) {
    const listing = await Result.tryPromise({
      try: () => readdir(root),
      catch: fileFailure(root),
    });
    // Names nobody could list would later look new and be removed, so only an absent folder is skipped.
    if (listing.isErr() && listing.error._tag === "FileUnusable")
      return Result.err(listing.error);
    if (listing.isErr()) continue;
    const entries = listing.value;
    for (const name of entries.filter((entry) => !entry.startsWith(".")))
      names.add(name);
  }
  return Result.ok(names);
}

export async function runSkillsCli(
  version: string,
  source: string,
  names: readonly string[],
  home: string,
): Promise<{ exitCode: number; timedOut: boolean }> {
  const cwd = await mkdtemp(join(tmpdir(), "skills-cli-cwd-"));
  await using _cwd = {
    [Symbol.asyncDispose]: async () => {
      await rm(cwd, { recursive: true, force: true });
    },
  };
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const fake = process.env["VENDOR_SKILL_CLI"];
  const cliArgs = skillCliArgs(version, source, names);
  const command =
    fake === undefined
      ? cliArgs
      : [process.execPath, fake, ...cliArgs.slice(3)];
  const env =
    fake === undefined
      ? {
          ...process.env,
          HOME: home,
          BUN_INSTALL_CACHE_DIR:
            process.env["BUN_INSTALL_CACHE_DIR"] ??
            resolve(homedir(), ".bun/install/cache"),
        }
      : { ...process.env, HOME: home };

  if (fake === undefined && Bun.which("bunx") === null)
    return { exitCode: 127, timedOut: false };

  const proc = Bun.spawn(command, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    cwd,
    env,
    signal,
    killSignal: "SIGTERM",
  });
  const exitCode = await proc.exited;
  return { exitCode, timedOut: signal.aborted };
}

/** Run an explicit skills CLI subcommand through the pinned Bun-based launcher. */
export async function runPinnedSkillsCommand(
  version: string,
  args: readonly string[],
  home: string,
  cwd: string,
): Promise<{ exitCode: number; timedOut: boolean }> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  if (Bun.which("bunx") === null) return { exitCode: 127, timedOut: false };
  const proc = Bun.spawn(
    ["bunx", "--bun", "--yes", `skills@${version}`, ...args],
    {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      cwd,
      env: {
        ...process.env,
        HOME: home,
        BUN_INSTALL_CACHE_DIR:
          process.env["BUN_INSTALL_CACHE_DIR"] ??
          resolve(homedir(), ".bun/install/cache"),
      },
      signal,
      killSignal: "SIGTERM",
    },
  );
  const exitCode = await proc.exited;
  return { exitCode, timedOut: signal.aborted };
}

export function newlyInstalledStowaways(
  before: SkillLock,
  after: SkillLock,
  requested: readonly string[],
): string[] {
  const old = new Set(Object.keys(before.skills));
  const asked = new Set(requested);
  return Object.keys(after.skills)
    .filter((name) => !old.has(name) && !asked.has(name))
    .toSorted();
}

export async function removeNewStowaways(
  home: string,
  before: SkillLock,
  after: SkillLock,
  requested: readonly string[],
  namesBefore: ReadonlySet<string>,
): Promise<Result<string[], SkillLockRefused | StowawayRemovalRefused>> {
  const stowaways = newlyInstalledStowaways(before, after, requested);
  if (stowaways.length === 0) return Result.ok([]);

  for (const stowaway of stowaways.filter(
    (candidate) => !namesBefore.has(candidate),
  ))
    await removeStowawayTargets(home, stowaway);

  const removed = new Set(stowaways);
  const skills = Object.fromEntries(
    Object.entries(after.skills).filter(([name]) => !removed.has(name)),
  );
  const lockPath = toolLockPath(home);
  const lockText = await Result.tryPromise({
    try: () => readFile(lockPath, "utf8"),
    catch: fileFailure(lockPath),
  });
  if (lockText.isErr())
    return Result.err(
      new StowawayRemovalRefused({ message: lockText.error.message }),
    );
  const parsed = parseSkillLock(lockText.value);
  if (parsed.isErr()) return Result.err(parsed.error);
  const written = await Result.tryPromise({
    try: () =>
      writeFile(
        lockPath,
        `${JSON.stringify({ ...parsed.value, skills }, null, 2)}\n`,
      ),
    catch: fileFailure(lockPath),
  });
  if (written.isErr())
    return Result.err(
      new StowawayRemovalRefused({ message: written.error.message }),
    );
  return Result.ok(stowaways);
}

async function removeStowawayTargets(
  home: string,
  name: string,
): Promise<void> {
  for (const target of [
    resolve(home, ".agents/skills", name),
    resolve(home, ".claude/skills", name),
  ]) {
    if (await entryExists(target))
      await rm(target, { recursive: true, force: true });
  }
}

export async function readInstalledLock(
  home: string,
): Promise<SkillLock | undefined> {
  return (await readToolLock(home)).unwrapOr(undefined);
}
