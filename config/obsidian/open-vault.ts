import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { cli } from "cleye";
import {
  access,
  mkdir,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

// Consumer: human, verdict lines. Register an unregistered directory, then open it on macOS.
// Evidence: obsidian-1.14.4.asar main.js (2026-10-15), C=ee("obsidian"),
// ipcMain.on("cli") writes C.cli via ae("obsidian",C). CLI At() requires R[id];
// TUI vault:open resolves an existing ID or reports "Vault not found". It cannot register.
// Never enable the CLI or touch Chromium storage just to open a folder.
// Exit: 0 opened / 2 FATAL. No signals are ever sent to Obsidian.
const REGISTRY = join(
  process.env["HOME"] ?? "",
  "Library/Application Support/obsidian/obsidian.json",
);
const Registry = z.record(z.string(), z.unknown());
const Vaults = z.record(z.string(), z.unknown());
const Vault = z.object({ path: z.string() });
const WAIT_MS = 20_000;

/** The obs registry exists but is not a JSON object with a usable `vaults` record; it is never replaced. */
export class RegistryUnreadable extends TaggedError("RegistryUnreadable")<{
  path: string;
  message: string;
}> {}

/** `pgrep` failed, so whether Obsidian is running is unknown; nothing is changed. */
export class ObsidianStateUnknown extends TaggedError("ObsidianStateUnknown")<{
  message: string;
}> {}

/** Obsidian refused a graceful quit or did not exit in time; it is never force-quit. */
export class ObsidianDidNotQuit extends TaggedError("ObsidianDidNotQuit")<{
  message: string;
}> {}

/** Another obs registration holds the lock, or the lock cannot be created. */
export class RegistrationLocked extends TaggedError("RegistrationLocked")<{
  lock: string;
  message: string;
}> {}

/** Obsidian refused the `obsidian://open` URI for the vault. */
class VaultNotOpened extends TaggedError("VaultNotOpened")<{
  uri: string;
  message: string;
}> {}

/** The vault could not be registered, prepared, or handed to a relaunched Obsidian. */
class VaultRegistrationFailed extends TaggedError("VaultRegistrationFailed")<{
  message: string;
}> {}

/** The open request was refused before any state changed. */
class OpenRequestRefused extends TaggedError("OpenRequestRefused")<{
  message: string;
}> {}

/** Every failure that opening a vault can return, before the caller's own prepare and beforeOpen failures. */
type VaultError =
  | RegistryUnreadable
  | ObsidianStateUnknown
  | ObsidianDidNotQuit
  | RegistrationLocked
  | VaultNotOpened
  | VaultRegistrationFailed;

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

export async function readRegistry(): Promise<
  Result<
    { data: Record<string, unknown>; vaults: Record<string, unknown> },
    RegistryUnreadable
  >
> {
  const text = (await exists(REGISTRY))
    ? await Bun.file(REGISTRY).text()
    : "{}";
  const parsed = jsonOf(Registry).safeParse(text);
  if (!parsed.success)
    return Result.err(
      new RegistryUnreadable({
        path: REGISTRY,
        message: `${REGISTRY}: invalid JSON object; refusing to replace it`,
      }),
    );
  const vaults = Vaults.safeParse(parsed.data["vaults"] ?? {});
  if (!vaults.success)
    return Result.err(
      new RegistryUnreadable({
        path: REGISTRY,
        message: `${REGISTRY}: invalid vaults; refusing to replace it`,
      }),
    );
  return Result.ok({ data: parsed.data, vaults: vaults.data });
}

async function containing(
  vaults: Record<string, unknown>,
  target: string,
): Promise<{ id: string; root: string } | undefined> {
  let best: { id: string; root: string } | undefined;
  for (const [id, value] of Object.entries(vaults)) {
    const vault = Vault.safeParse(value);
    if (!vault.success || !(await exists(vault.data.path))) continue;
    if (!(await stat(vault.data.path)).isDirectory()) continue;
    const root = await realpath(vault.data.path);
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (target !== root && !target.startsWith(prefix)) continue;
    if (best === undefined || root.length > best.root.length)
      best = { id, root };
  }
  return best;
}

export async function command(
  args: string[],
  waitMs = WAIT_MS,
): Promise<{ exit: number; stderr: string }> {
  const executable = args[0];
  if (executable === undefined || Bun.which(executable) === null)
    return {
      exit: 127,
      stderr: `required command not found: ${executable ?? "<empty>"}`,
    };
  const signal = AbortSignal.timeout(waitMs);
  const child = Bun.spawn(args, {
    stdout: "ignore",
    stderr: "pipe",
    signal,
  });
  const [exit, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (signal.aborted)
    return { exit: 2, stderr: `${executable} timed out after ${waitMs} ms` };
  return { exit, stderr: stderr.slice(0, 2_000) };
}

export async function running(): Promise<
  Result<boolean, ObsidianStateUnknown>
> {
  const result = await command(["pgrep", "-x", "Obsidian"]);
  if (result.exit > 1)
    return Result.err(
      new ObsidianStateUnknown({
        message: `pgrep failed: ${result.stderr}`,
      }),
    );
  return Result.ok(result.exit === 0);
}

export async function quit(): Promise<
  Result<void, ObsidianDidNotQuit | ObsidianStateUnknown>
> {
  const result = await command(["osascript", "-e", 'quit app "Obsidian"']);
  if (result.exit !== 0)
    return Result.err(
      new ObsidianDidNotQuit({
        message: `Obsidian refused graceful quit: ${result.stderr}`,
      }),
    );
  const deadline = performance.now() + WAIT_MS;
  while (performance.now() < deadline) {
    const active = await running();
    if (active.isErr()) return Result.err(active.error);
    if (!active.value) return Result.ok(undefined);
    await Bun.sleep(250);
  }
  return Result.err(
    new ObsidianDidNotQuit({
      message:
        "Obsidian did not quit within 20 seconds; registry unchanged (no forced termination)",
    }),
  );
}

export async function atomicWrite(
  data: Record<string, unknown>,
): Promise<void> {
  const temp = `${REGISTRY}.${crypto.randomUUID()}.tmp`;
  const mode = (await exists(REGISTRY))
    ? (await stat(REGISTRY)).mode & 0o777
    : 0o600;
  await using _cleanup = {
    async [Symbol.asyncDispose]() {
      if (await exists(temp)) await unlink(temp);
    },
  };
  await Bun.write(temp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  await rename(temp, REGISTRY);
}

async function openUri(
  id: string,
  root: string,
  target: string,
): Promise<Result<void, VaultNotOpened>> {
  const query =
    target === root
      ? `vault=${encodeURIComponent(id)}`
      : `path=${encodeURIComponent(target)}`;
  const uri = `obsidian://open?${query}`;
  const result = await command(["open", uri]);
  if (result.exit !== 0)
    return Result.err(
      new VaultNotOpened({
        uri,
        message: `could not open ${uri}: ${result.stderr}`,
      }),
    );
  process.stdout.write(`OPEN  ${uri}\n`);
  return Result.ok(undefined);
}

export async function acquireLock(
  lock: string,
): Promise<Result<void, RegistrationLocked>> {
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    const locked = await mkdir(lock).then(
      () => true,
      () => false,
    );
    if (locked) return Result.ok(undefined);
    if (!(await exists(lock)))
      return Result.err(
        new RegistrationLocked({
          lock,
          message: `cannot create registration lock ${lock}`,
        }),
      );
    await Bun.sleep(250);
  }
  return Result.err(
    new RegistrationLocked({
      lock,
      message: `timed out waiting for another obs registration: ${lock}`,
    }),
  );
}

async function register<P = never, B = never>(
  target: string,
  prepare?: () => Promise<Result<void, P>>,
  beforeOpen?: () => Promise<Result<void, B>>,
): Promise<Result<void, VaultError | P | B>> {
  const active = await running();
  if (active.isErr()) return Result.err(active.error);
  if (active.value) {
    const stopped = await quit();
    if (stopped.isErr()) return stopped;
  }
  // Read AFTER graceful quit: Obsidian flushes its latest entries while exiting.
  // Restore the app even if validation, disk writes, or plugin application fail.
  let launched = false;
  const outcome = await Promise.try(async () => {
    const latest = await readRegistry();
    if (latest.isErr()) return Result.err(latest.error);
    let match = await containing(latest.value.vaults, target);
    // A shadow needs its own plugin state even when an ancestor is a registered local vault.
    if (prepare !== undefined && match?.root !== target) match = undefined;
    const needsApply = match === undefined || prepare !== undefined;
    if (match === undefined) {
      let id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      while (Object.hasOwn(latest.value.vaults, id))
        id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      // Append only: retain every existing entry, field, and their insertion order.
      Object.defineProperty(latest.value.vaults, id, {
        value: { path: target, ts: Temporal.Now.instant().epochMilliseconds },
        enumerable: true,
      });
      latest.value.data["vaults"] = latest.value.vaults;
      await atomicWrite(latest.value.data);
      process.stdout.write(`SET   registered ${target} as ${id}\n`);
      match = { id, root: target };
    }
    if (needsApply) {
      const applied = await command(
        [
          process.execPath,
          join(import.meta.dir, "apply.ts"),
          "--vault",
          target,
        ],
        120_000,
      );
      if (applied.exit !== 0 && prepare !== undefined)
        return Result.err(
          new VaultRegistrationFailed({
            message: `house settings incomplete: ${applied.stderr}`,
          }),
        );
      if (applied.exit !== 0)
        process.stderr.write(
          `WARN: house settings incomplete: ${applied.stderr}\nRun: bun ${JSON.stringify(join(import.meta.dir, "apply.ts"))} --vault ${JSON.stringify(target)}\n`,
        );
    }
    if (prepare !== undefined) {
      const prepared = await prepare();
      if (prepared.isErr()) return prepared;
    }
    const launch = await command(["open", "-a", "Obsidian"]);
    if (launch.exit !== 0)
      return Result.err(
        new VaultRegistrationFailed({
          message: `could not relaunch Obsidian: ${launch.stderr}`,
        }),
      );
    launched = true;
    if (beforeOpen !== undefined) {
      const ready = await beforeOpen();
      if (ready.isErr()) return ready;
    }
    return openUri(match.id, match.root, target);
  }).then(
    (value) => value,
    (error: unknown): Result<void, VaultRegistrationFailed> =>
      Result.err(new VaultRegistrationFailed({ message: errorMessage(error) })),
  );
  if (active.value && !launched) await command(["open", "-a", "Obsidian"]);
  return outcome;
}

export async function openVault<P = never, B = never>(
  target: string,
  prepare?: () => Promise<Result<void, P>>,
  beforeOpen?: () => Promise<Result<void, B>>,
): Promise<Result<void, VaultError | P | B>> {
  const registry = await readRegistry();
  if (registry.isErr()) return Result.err(registry.error);
  const match = await containing(registry.value.vaults, target);
  if (match !== undefined && prepare === undefined)
    return openUri(match.id, match.root, target);
  await mkdir(dirname(REGISTRY), { recursive: true });
  const lock = `${REGISTRY}.obs-lock`;
  const locked = await acquireLock(lock);
  if (locked.isErr()) return Result.err(locked.error);
  await using _unlock = {
    async [Symbol.asyncDispose]() {
      await rmdir(lock);
    },
  };
  return await register(target, prepare, beforeOpen);
}

async function main(): Promise<Result<void, OpenRequestRefused | VaultError>> {
  const parsed = cli({
    name: "open-vault.ts",
    strictFlags: true,

    parameters: ["[dir]"],
    help: {
      description:
        "Register a directory as an Obsidian vault and open it; OBS_DRY_RUN=1 writes nothing.",
    },
  });
  if (parsed._.length > 1)
    return Result.err(
      new OpenRequestRefused({ message: "usage: open-vault.ts [dir]" }),
    );
  if (
    (process.env["SSH_CONNECTION"] ?? "") !== "" ||
    (process.env["SSH_TTY"] ?? "") !== ""
  )
    return Result.err(
      new OpenRequestRefused({
        message: "run obs in a local macOS shell",
      }),
    );
  const target = await realpath(parsed._.dir ?? process.cwd());
  if (!(await stat(target)).isDirectory())
    return Result.err(
      new OpenRequestRefused({ message: `${target}: not a directory` }),
    );
  const registry = await readRegistry();
  if (registry.isErr()) return Result.err(registry.error);
  const match = await containing(registry.value.vaults, target);
  if (process.env["OBS_DRY_RUN"] === "1") {
    if (match === undefined)
      process.stdout.write(
        `DRY   register ${target}; apply house settings; relaunch Obsidian; open obsidian://open?vault=<new-id>\n`,
      );
    else
      process.stdout.write(
        `obsidian://open?${target === match.root ? `vault=${encodeURIComponent(match.id)}` : `path=${encodeURIComponent(target)}`}\n`,
      );
    return Result.ok(undefined);
  }
  return openVault(target);
}

if (import.meta.main) {
  const outcome = await Promise.try(main).then(
    (result) => result,
    (error: unknown): Result<void, OpenRequestRefused> =>
      Result.err(new OpenRequestRefused({ message: errorMessage(error) })),
  );
  if (outcome.isErr()) {
    process.stderr.write(`FATAL: ${outcome.error.message}\n`);
    process.exitCode = 2;
  }
}
