// Consumer: obs wrapper / vouched receiver. Remove one exact shadow, recoverably.
import {
  exists,
  fileFailure,
  type FileUnusable,
  textIfAny,
} from "@dotfiles/shared/src/files.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { cli } from "cleye";
import { realpath, rmdir, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import {
  acquireLock,
  atomicWrite,
  command,
  type ObsidianDidNotQuit,
  type ObsidianStateUnknown,
  quit,
  readRegistry,
  type RegistrationLocked,
  type RegistryUnreadable,
  running,
} from "#root/open-vault.ts";

/** The shadow vault named by the request is not removed; the message says why. */
class ShadowNotForgotten extends TaggedError("ShadowNotForgotten")<{
  message: string;
}> {}

/** Every failure that removing a shadow vault can return. */
type ForgetError =
  | ShadowNotForgotten
  | FileUnusable
  | RegistryUnreadable
  | RegistrationLocked
  | ObsidianStateUnknown
  | ObsidianDidNotQuit;

/** The real path of a vault's folder; undefined when it is gone. */
async function folder(
  path: string,
): Promise<Result<string | undefined, FileUnusable>> {
  const real = await Result.tryPromise({
    try: () => realpath(path),
    catch: fileFailure(path),
  });
  return real.isErr() && real.error._tag === "FileUnusable"
    ? Result.err(real.error)
    : Result.ok(real.unwrapOr(undefined));
}

export async function forgetShadow(
  selector:
    | { kind: "profile"; value: string }
    | { kind: "path"; value: string },
): Promise<Result<void, ForgetError>> {
  const home = process.env["HOME"] ?? "";
  const registry = join(
    home,
    "Library/Application Support/obsidian/obsidian.json",
  );
  if (!(await exists(registry)))
    return Result.err(
      new ShadowNotForgotten({
        message: "unknown shadow vault: no registry",
      }),
    );
  const shadows = await folder(join(home, ".obsidian-remote/vaults"));
  if (shadows.isErr()) return Result.err(shadows.error);
  const base = shadows.value;
  if (base === undefined)
    return Result.err(
      new ShadowNotForgotten({
        message: "unknown shadow vault: no shadow directory",
      }),
    );
  const lock = `${registry}.obs-lock`;
  const locked = await acquireLock(lock);
  if (locked.isErr()) return locked;
  await using _unlock = {
    async [Symbol.asyncDispose]() {
      await rmdir(lock);
    },
  };
  const locate = async () => {
    const state = await readRegistry();
    if (state.isErr()) return Result.err(state.error);
    const matches: { id: string; path: string }[] = [];
    for (const [id, value] of Object.entries(state.value.vaults)) {
      const entry = z.object({ path: z.string() }).safeParse(value);
      if (!entry.success) continue;
      const real = await folder(entry.data.path);
      if (real.isErr()) return Result.err(real.error);
      const path = real.value;
      if (path?.startsWith(base + sep) !== true) continue;
      const dataFile = join(path, ".obsidian/plugins/remote-ssh/data.json");
      const text = await textIfAny(dataFile);
      if (text.isErr()) return Result.err(text.error);
      const data = jsonOf(
        z.object({ autoConnectProfileId: z.string().min(1) }),
      ).safeParse(text.value);
      if (!data.success) continue;
      if (
        (selector.kind === "profile" &&
          data.data.autoConnectProfileId === selector.value) ||
        (selector.kind === "path" && path === selector.value)
      )
        matches.push({ id, path });
    }
    if (matches.length !== 1)
      return Result.err(
        new ShadowNotForgotten({
          message: `unknown or ambiguous shadow vault (${matches.length} exact matches)`,
        }),
      );
    const match = matches[0];
    if (match === undefined)
      return Result.err(
        new ShadowNotForgotten({ message: "unknown shadow vault" }),
      );
    // A second registry entry for the same directory makes directory removal non-exclusive.
    for (const [id, value] of Object.entries(state.value.vaults)) {
      const entry = z.object({ path: z.string() }).safeParse(value);
      const real = entry.success
        ? await folder(entry.data.path)
        : Result.ok(undefined);
      // An entry that cannot be resolved may be inside the directory, so nothing is removed.
      if (real.isErr()) return Result.err(real.error);
      const other = real.value;
      if (
        id !== match.id &&
        other !== undefined &&
        (other === match.path || other.startsWith(match.path + sep))
      )
        return Result.err(
          new ShadowNotForgotten({
            message:
              "shadow directory contains another registry entry; refusing removal",
          }),
        );
    }
    return Result.ok({ ...state.value, match });
  };
  const initial = await locate();
  if (initial.isErr()) return initial;
  if (Bun.which("rip") === null)
    return Result.err(
      new ShadowNotForgotten({
        message: "rip is required for recoverable shadow removal",
      }),
    );
  const graveyard = resolve(
    process.env["GRAVEYARD"] ??
      process.env["RIP_GRAVEYARD"] ??
      join(
        process.env["XDG_DATA_HOME"] ?? join(home, ".local/share"),
        "graveyard",
      ),
  );
  if (
    graveyard === initial.value.match.path ||
    graveyard.startsWith(initial.value.match.path + sep)
  )
    return Result.err(
      new ShadowNotForgotten({
        message: "graveyard must be outside the shadow vault",
      }),
    );
  const active = await running();
  if (active.isErr()) return Result.err(active.error);
  if (active.value) {
    const stopped = await quit();
    if (stopped.isErr()) return stopped;
  }
  // Graceful quit may flush registry entries; re-read and revalidate before mutation.
  const latest = await locate();
  if (latest.isErr()) return latest;
  const { data, vaults, match } = latest.value;
  const remaining = Object.fromEntries(
    Object.entries(vaults).filter(([id]) => id !== match.id),
  );
  await atomicWrite({ ...data, vaults: remaining });
  const moved = await command([
    "rip",
    "--graveyard",
    graveyard,
    "--",
    match.path,
  ]);
  if (moved.exit !== 0) {
    await atomicWrite(data);
    return Result.err(
      new ShadowNotForgotten({
        message: `rip failed; registry restored: ${moved.stderr}`,
      }),
    );
  }
  process.stdout.write(
    `FORGET ${match.path}; recover with rip from ${graveyard}\n`,
  );
  return Result.ok(undefined);
}

if (import.meta.main) {
  const outcome = await Promise.try(async () => {
    const args = cli({
      name: "forget-shadow.ts",
      strictFlags: true,

      parameters: ["[dir]"],
    });
    if (args._.length > 1)
      return Result.err(
        new ShadowNotForgotten({
          message: "usage: forget-shadow.ts [dir]",
        }),
      );
    const target = await realpath(args._.dir ?? process.cwd());
    if (!(await stat(target)).isDirectory())
      return Result.err(
        new ShadowNotForgotten({ message: "not a shadow directory" }),
      );
    return forgetShadow({ kind: "path", value: target });
  }).then(
    (value) => value,
    (error: unknown): Result<void, ShadowNotForgotten> =>
      Result.err(new ShadowNotForgotten({ message: String(error) })),
  );
  if (outcome.isErr()) {
    process.stderr.write(`FATAL: ${outcome.error.message}\n`);
    process.exitCode = 2;
  }
}
