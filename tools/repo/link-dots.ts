// `mise run link:dots` — realizes the dotfile links (macOS, WSL, plain Linux) declared in
// tools/repo/config-registry.ts (LINKS, ETC_LINKS, RETIRED, TOOL_OWNED), then renders the generated half
// of $HOME. Do not duplicate link lists anywhere else; add a link to LINKS there. Layout is topic-first:
// one tool = one directory. Consumer: a human or agent reading verdict lines
// (linked / skip / pruned / drift), and `mise run doctor`, which reads the `drift: ` lines.
//
// Port of scripts/link-dots.sh (2026-10-05). It had grown OS branches, a version gate, two prune
// passes and a read-only mode — exactly the "first conditional is the signal" of writing-bun-scripts
// BG0. Its old exemption ("runs before brew/bun exist") had stopped being true: the .sh already
// called `bun render-claude-settings.ts`, and every caller (machine-init.ts,
// the post-merge hook) runs after bun and `mise run deps`. Deliberate changes from the .sh:
//   - plain Linux (a rented box, a VM) is a real target, not "neither macOS nor WSL" noise;
//   - `--force` onto a REAL DIRECTORY skips loudly: `ln -sfn src dir` put the link INSIDE it;
//   - an unknown platform is FATAL instead of a warning followed by a partial run.
//
// Modes (one script + a flag, not two scripts):
//   (default)  SAFE  — idempotent: never replace a non-symlink, no sudo unless a link is missing.
//                      Default so the post-merge hook can relink on every pull.
//   --force          — replace a regular file with the symlink (initial setup / fixing drift).
//   --check          — READ-ONLY: change nothing, print one `drift: ` line per declared link that
//                      is not realized, exit 1 if any. The settings render is skipped here;
//                      doctor compares it separately.
// Inputs from the environment (so tests and doctor can point it at fixtures): HOME, DOTFILES.
// Exit: 0 done / no drift · 1 drift or unreachable links · 2 FATAL or usage error.

import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { hostname, homedir } from "node:os";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { cli } from "cleye";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";
import { entry } from "@dotfiles/shared/src/entry.ts";
import { exists, fileFailure } from "@dotfiles/shared/src/files.ts";
import {
  hasSystemd,
  launchctl,
  systemctl,
  type Ask,
} from "@dotfiles/shared/src/service-manager.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import {
  deployCccDaemon,
  type DaemonNotDeployed,
} from "@dotfiles/cocoindex/deploy-daemon.ts";
import { STALE_DRIVE_MOUNT_REPAIR } from "@dotfiles/wsl/drive-mount.ts";
import {
  renderRefusal,
  type RenderSourceRefused,
} from "#root/render-source.ts";
import {
  ETC_LINKS,
  LINKS,
  RETIRED,
  TOOL_OWNED,
  unitSource,
  type When,
} from "#root/config-registry.ts";

type Os = "mac" | "wsl" | "linux";
type Mode = "safe" | "force" | "check";
export type Ctx = {
  home: string;
  dotfiles: string;
  os: Os;
  mode: Mode;
  drift: string[];
  changedLinks?: Set<string>;
  unreachable?: Set<string>;
  failures?: LinkRefused[];
  stateHome?: string;
};

const unreachableError = z.object({
  code: z.enum(["ENODEV", "ENOTCONN", "EIO", "ESTALE"]),
});

const SystemError = z.object({
  code: z.string().optional(),
  path: z.string().optional(),
});

/** A link or a directory walk was refused; `code` and `path` are the system's, where it gave them. */
class LinkRefused extends TaggedError("LinkRefused")<{
  code: string | undefined;
  path: string;
  message: string;
}> {}

const linkRefused =
  (path: string) =>
  (cause: unknown): LinkRefused => {
    const system = SystemError.safeParse(cause).data;
    return new LinkRefused({
      code: system?.code,
      path: system?.path ?? path,
      message: errorMessage(cause),
    });
  };

/** A step refused, and the run stops there; the message says how to repair it. */
class LinkRunStopped extends TaggedError("LinkRunStopped")<{
  message: string;
}> {}

type Step = Promise<Result<void, LinkRunStopped>>;

const stop = (message: string) => Result.err(new LinkRunStopped({ message }));
const REPAIR = "repair: mise run link:dots";

/** A stale optional filesystem must not prevent unrelated links or units from deploying. */
function withReachablePath(ctx: Ctx, path: string, apply: () => void): void {
  if (
    [...(ctx.unreachable ?? [])].some(
      (root) => path === root || path.startsWith(`${root}${sep}`),
    )
  )
    return;
  const result = Result.try({ try: apply, catch: linkRefused(path) });
  if (result.isOk()) return;
  recordPathError(ctx, result.error);
}

function recordPathError(ctx: Ctx, error: LinkRefused): void {
  const parsed = unreachableError.safeParse(error);
  if (!parsed.success) {
    ctx.failures ??= [];
    ctx.failures.push(error);
    return;
  }
  const failedPath = error.path;
  ctx.unreachable ??= new Set();
  if (ctx.unreachable.has(failedPath)) return;
  ctx.unreachable.add(failedPath);
  process.stderr.write(
    `skip (unreachable ${parsed.data.code}): ${failedPath}; repair: ${STALE_DRIVE_MOUNT_REPAIR}\n`,
  );
  if (ctx.mode === "check")
    drift(ctx, `${failedPath} (unreachable ${parsed.data.code})`);
}

// Prune: a link this script USED to create keeps pointing into the repo after the source is
// renamed or deleted. Only symlinks INTO this repo that no longer resolve are removed — foreign or
// healthy links are never touched. EVERY directory linked into is swept: until 2026-09-10 only
// ~/.claude was, and retiring mcp-reaper left dead links in ~/.local/bin and the systemd dir.
// A new destination directory needs a line here.
const PRUNE_DIRS = [
  ".config/git",
  ".config/jj/conf.d",
  ".claude",
  ".claude/agents",
  ".local/bin",
  ".config/systemd/user",
  "Library/LaunchAgents",
  ".codex",
  ".config",
  ".ssh/config.d",
] as const;

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

function drift(ctx: Ctx, line: string): void {
  ctx.drift.push(line);
  say(`drift: ${line}`);
}

/** The raw target of a symlink (never resolved); null when p is not a symlink or is absent. */
function readLink(p: string): string | null {
  const st = lstatSync(p, { throwIfNoEntry: false });
  return st?.isSymbolicLink() === true ? readlinkSync(p) : null;
}

function isDir(p: string): boolean {
  return statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Whether the path leads to something; one that cannot be looked at throws to withReachablePath. */
function leads(p: string): boolean {
  return statSync(p, { throwIfNoEntry: false }) !== undefined;
}

function whatIs(p: string): string {
  return readLink(p) ?? (leads(p) ? "a real file" : "nothing");
}

const WHEN: Record<When, readonly Os[]> = {
  all: ["mac", "wsl", "linux"],
  mac: ["mac"],
  wsl: ["wsl"],
  linux: ["linux"],
  "not-mac": ["wsl", "linux"],
};

export function applies(when: When, os: Os): boolean {
  return WHEN[when].includes(os);
}

/** Link <repo-relative source> to an absolute destination, honoring the mode. */
export function link(ctx: Ctx, rel: string, dst: string): void {
  withReachablePath(ctx, dst, () => {
    const src = join(ctx.dotfiles, rel);
    if (!leads(src)) {
      say(`skip (missing): ${src}`);
      return;
    }
    linkTarget(ctx, src, dst);
  });
}

function linkTarget(ctx: Ctx, src: string, dst: string): void {
  if (readLink(dst) === src) return;
  if (ctx.mode === "check") {
    drift(ctx, `${dst} (want -> ${src}; have ${whatIs(dst)})`);
    return;
  }
  const st = lstatSync(dst, { throwIfNoEntry: false });
  if (st?.isSymbolicLink() === true) unlinkSync(dst);
  else if (st !== undefined && !moveAside(ctx, dst)) return;
  mkdirSync(dirname(dst), { recursive: true });
  symlinkSync(src, dst);
  ctx.changedLinks?.add(dst);
  say(`linked: ${dst} -> ${src}`);
}

/** Resolve Drive without persisting the user's Google account folder name. */
type DriveCache = {
  version: 1;
  host: string;
  root: string;
  personal: string | null;
};
const driveCacheSchema = jsonOf(
  z.object({
    version: z.literal(1),
    host: z.string(),
    root: z.string(),
    personal: z.string().nullable(),
  }),
);

const DRIVE_MAX_DEPTH = 6;
const DRIVE_MAX_DISCOVERY_MS = 15_000;

function driveCachePath(home: string): string {
  const host = hostname().replaceAll(/[^a-zA-Z0-9._-]/gu, "_");
  return join(home, ".local/state/dotfiles", `google-drive-${host}.json`);
}

async function readDriveCache(path: string): Promise<DriveCache | undefined> {
  const text = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  // Only a cache: absent or unreadable, the targets are discovered again.
  if (!text.isOk()) return undefined;
  const parsed = driveCacheSchema.safeParse(text.value);
  return parsed.success && parsed.data.host === hostname()
    ? parsed.data
    : undefined;
}

async function writeDriveCache(
  path: string,
  root: string,
  personal: string | undefined,
): Promise<void> {
  // Only a cache: a failed write costs the next run a rediscovery and nothing else.
  await Result.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      const value: DriveCache = {
        version: 1,
        host: hostname(),
        root,
        personal: personal ?? null,
      };
      const temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      await rename(temp, path);
    },
    catch: fileFailure(path),
  });
}

async function cachedWslDriveTargets(
  home: string,
  root: string,
  cachePath: string,
  discoveryMsMax: number,
  persistCache: boolean,
): Promise<{ root?: string; personal?: string }> {
  const cached = await readDriveCache(cachePath);
  if (cached !== undefined) {
    const rootResolves = isDir(cached.root);
    const personalResolves = cached.personal === null || isDir(cached.personal);
    if (rootResolves && personalResolves) {
      return {
        root: cached.root,
        ...(cached.personal === null ? {} : { personal: cached.personal }),
      };
    }
  }

  if (!isDir(root)) return {};

  // Existing links are the previous successful discovery receipt. Promote it into the cache so
  // hosts already deployed before this cache existed do not repeat the expensive Drive walk.
  const linkedPersonal = readLink(join(home, "Personal-Drive"));
  const relativeTarget =
    linkedPersonal === null
      ? undefined
      : relative(resolve(root), resolve(linkedPersonal));
  if (
    linkedPersonal !== null &&
    isAbsolute(linkedPersonal) &&
    isDir(linkedPersonal) &&
    relativeTarget !== undefined &&
    (relativeTarget === "" ||
      (!isAbsolute(relativeTarget) &&
        relativeTarget !== ".." &&
        !relativeTarget.startsWith(`..${sep}`)))
  ) {
    if (persistCache) await writeDriveCache(cachePath, root, linkedPersonal);
    return { root, personal: linkedPersonal };
  }

  const myDrive = join(root, "My Drive");
  if (!isDir(myDrive)) {
    if (persistCache) await writeDriveCache(cachePath, root, undefined);
    return { root };
  }

  say(
    `discover Google Drive Personal-Drive: waiting on drvfs directory metadata under My Drive (depth ≤ ${DRIVE_MAX_DEPTH}, time ≤ ${discoveryMsMax / 1000}s)`,
  );
  const start = performance.now();
  const pending: { dir: string; depth: number }[] = [
    { dir: myDrive, depth: 0 },
  ];
  let next = 0;
  let personal: string | undefined;
  let unsearched = false;
  while (next < pending.length && performance.now() - start < discoveryMsMax) {
    const current = pending[next];
    next += 1;
    if (current === undefined || current.depth > DRIVE_MAX_DEPTH) continue;
    const listed = Result.try({
      try: () => readdirSync(current.dir, { withFileTypes: true }),
      catch: fileFailure(current.dir),
    });
    if (listed.isErr() && listed.error._tag === "FileUnusable") {
      say(`could not search ${current.dir}: ${listed.error.message}`);
      unsearched = true;
    }
    if (listed.isErr()) continue;
    const directories = listed.value.filter((child) => child.isDirectory());
    const target = directories.find((child) => child.name === "Personal-Drive");
    if (target !== undefined) {
      personal = join(current.dir, target.name);
      break;
    }
    if (current.depth < DRIVE_MAX_DEPTH)
      pending.push(
        ...directories.map((child) => ({
          dir: join(current.dir, child.name),
          depth: current.depth + 1,
        })),
      );
  }
  if (personal === undefined && performance.now() - start >= discoveryMsMax)
    say(
      `Google Drive discovery stopped at its ${discoveryMsMax / 1000}s time limit`,
    );
  // "No Personal-Drive" is not remembered when a folder could not be searched.
  if (persistCache && (personal !== undefined || !unsearched))
    await writeDriveCache(cachePath, root, personal);
  return { root, ...(personal === undefined ? {} : { personal }) };
}

export async function googleDriveTargets(
  home: string,
  os: Os,
  options: {
    wslRoot?: string;
    cachePath?: string;
    discoveryMsMax?: number;
    persistCache?: boolean;
  } = {},
): Promise<{ root?: string; personal?: string }> {
  let root: string | undefined;
  if (os === "mac") {
    const cloud = join(home, "Library/CloudStorage");
    const matches = isDir(cloud)
      ? readdirSync(cloud)
          .filter((name) => name.startsWith("GoogleDrive-"))
          .map((name) => join(cloud, name))
          .filter((path) => isDir(path))
      : [];
    if (matches.length === 1) root = matches[0];
  } else if (os === "wsl") {
    root = options.wslRoot ?? "/mnt/g";
    return cachedWslDriveTargets(
      home,
      root,
      options.cachePath ?? driveCachePath(home),
      options.discoveryMsMax ?? DRIVE_MAX_DISCOVERY_MS,
      options.persistCache ?? true,
    );
  }
  if (root === undefined) return {};

  const myDrive = join(root, "My Drive");
  const found: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6 || found.length > 1) return;
    const listed = await Result.tryPromise({
      try: () => readdir(dir, { withFileTypes: true }),
      catch: fileFailure(dir),
    });
    // Nothing is deleted on this answer, so an unreadable folder is reported and the walk goes on.
    if (!listed.isOk() && listed.error._tag === "FileUnusable")
      say(`could not search ${dir}: ${listed.error.message}`);
    if (!listed.isOk()) return;
    for (const child of listed.value) {
      if (!child.isDirectory()) continue;
      const path = join(dir, child.name);
      if (child.name === "Personal-Drive") found.push(path);
      else await visit(path, depth + 1);
    }
  };
  if (isDir(myDrive)) await visit(myDrive, 0);
  return {
    root,
    ...(found.length === 1 ? { personal: found[0] } : {}),
  };
}

export async function linkGoogleDrive(ctx: Ctx): Promise<void> {
  if (ctx.os === "linux") return;
  const path =
    ctx.os === "wsl" ? "/mnt/g" : join(ctx.home, "Library/CloudStorage");
  if (
    [...(ctx.unreachable ?? [])].some(
      (root) => path === root || path.startsWith(`${root}${sep}`),
    )
  )
    return;
  const result = await Result.tryPromise({
    try: async () => {
      const targets = await googleDriveTargets(ctx.home, ctx.os, {
        persistCache: ctx.mode !== "check",
      });
      for (const [, source, name] of LINKS) {
        if (!source.startsWith("@google-drive/")) continue;
        const isRoot = source === "@google-drive/root";
        const token = isRoot ? "root" : "personal";
        const target = isRoot ? targets.root : targets.personal;
        const dst = join(ctx.home, name);
        if (target === undefined) {
          reportDriveUnavailable(ctx, dst, token);
          continue;
        }
        withReachablePath(ctx, dst, () => {
          linkTarget(ctx, target, dst);
        });
      }
    },
    catch: linkRefused(path),
  });
  if (!result.isOk()) recordPathError(ctx, result.error);
}

function reportDriveUnavailable(ctx: Ctx, dst: string, token: string): void {
  if (ctx.mode === "check") {
    drift(
      ctx,
      `${dst} (Google Drive ${token} target unavailable or ambiguous)`,
    );
    return;
  }
  say(`skip (Google Drive ${token} unavailable or ambiguous): ${dst}`);
}

// A real file or directory where a link belongs. SAFE leaves it; --force MOVES it to
// <dst>.pre-dotfiles, never deletes it: the .sh unlinked files and `rm -rf`ed a real karabiner dir,
// so a --force on a hand-edited config was unrecoverable. An existing backup is never overwritten.
function moveAside(ctx: Ctx, dst: string): boolean {
  const backup = `${dst}.pre-dotfiles`;
  if (ctx.mode === "safe") {
    say(`skip (exists, not symlink): ${dst}`);
    return false;
  }
  if (lstatSync(backup, { throwIfNoEntry: false }) !== undefined) {
    say(
      `skip (exists, and ${backup} is taken — compare and remove one by hand): ${dst}`,
    );
    return false;
  }
  renameSync(dst, backup);
  say(`moved aside: ${dst} -> ${backup}`);
  return true;
}

/** OpenSSH >= 9.9 parses `Match sessiontype` / `Match command`; older clients die on them. */
export function sshSupportsAttachMatch(sshV: string): boolean {
  const m = /OpenSSH_(\d+)\.(\d+)/u.exec(sshV);
  if (m === null) return false;
  return Number(m[1]) * 100 + Number(m[2]) >= 909;
}

async function sshVersion(): Promise<string> {
  if (Bun.which("ssh") === null) return "no ssh client";
  const proc = Bun.spawn(["ssh", "-V"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [stderr, stdout] = await Promise.all([
    proc.stderr.text(),
    proc.stdout.text(),
  ]);
  await proc.exited;
  return `${stderr}${stdout}`.trim();
}

// The smart-open attach forward uses Match keywords OpenSSH added in 9.9; an older client treats
// them as a FATAL parse error and every ssh fails (see config/ssh/config). Link it only where they parse;
// on an older client a leftover link into the repo is drift (it breaks ssh), not a harmless extra.
export function linkSshAttach(ctx: Ctx, sshV: string): void {
  const dst = join(ctx.home, ".ssh/config.d/smart-open-attach.conf");
  if (sshSupportsAttachMatch(sshV)) {
    link(ctx, "config/ssh/smart-open-attach.conf", dst);
    return;
  }
  const target = readLink(dst);
  if (target === null || !target.startsWith(`${ctx.dotfiles}/`)) return;
  if (ctx.mode === "check") {
    drift(ctx, `${dst} (needs OpenSSH >= 9.9; this client: ${sshV})`);
    return;
  }
  unlinkSync(dst);
  say(`removed (ssh < 9.9): ${dst}`);
}

// ~/.ssh must exist and be 700 before ssh reads anything in it; unlike ~/.config the linker cannot
// assume a fresh machine has it.
function ensureSshDir(ctx: Ctx): void {
  const dir = join(ctx.home, ".ssh");
  if (ctx.mode === "check" || isDir(dir)) return;
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
}

/** The real path of the declared source `path` leads to; a refusal when it leads elsewhere or nowhere. */
async function declaredLink(
  ctx: Ctx,
  path: string,
  source = unitSource(basename(path)),
): Promise<Result<string, LinkRunStopped>> {
  const name = basename(path);
  if (source === undefined) return stop(`${name} is not declared; ${REPAIR}`);
  const ends = await Result.tryPromise({
    try: () =>
      Promise.all([realpath(path), realpath(join(ctx.dotfiles, source))]),
    catch: fileFailure(path),
  });
  if (ends.isErr())
    return stop(
      `${name} is not the declared link: ${ends.error.message}; ${REPAIR}`,
    );
  const [target, wanted] = ends.value;
  return target === wanted
    ? Result.ok(wanted)
    : stop(
        `${name} is not the declared link: it leads to ${target}; ${REPAIR}`,
      );
}

function linkEtc(ctx: Ctx, rel: string, dst: string, apply: string): void {
  // resolve, not join: "/dev/null" (a masked unit) stays what it is.
  const src = resolve(ctx.dotfiles, rel);
  if (readLink(dst) === src) return;
  // No parent directory means the consumer is not installed here (a distro without
  // openssh-server has no /etc/ssh/sshd_config.d): nothing would read the link. A systemd drop-in
  // directory is not made by any package, so there the consumer is systemd itself.
  const units = "/etc/systemd/system";
  const parent = dirname(dst);
  const dropIn = parent.startsWith(`${units}/`) && parent.endsWith(".d");
  if (!isDir(dropIn ? units : parent)) return;
  if (ctx.mode === "check") {
    drift(ctx, `${dst} (want -> ${src})`);
    return;
  }
  // -n: never wait for a password. A non-interactive run would hang on it once per link; the
  // skip line below names the command instead.
  const quiet = {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  } as const;
  // Where mkdir fails, ln fails too and its line names the commands.
  if (dropIn) Bun.spawnSync(["sudo", "-n", "mkdir", "-p", parent], quiet);
  const r = Bun.spawnSync(["sudo", "-n", "ln", "-sfn", src, dst], quiet);
  const byHand = `sudo ln -sfn ${src} ${dst}`;
  const commands = dropIn ? `sudo mkdir -p ${parent} && ${byHand}` : byHand;
  say(
    r.exitCode === 0
      ? `linked: ${dst} -> ${src} (sudo) — apply: ${apply}`
      : `skip: ${dst} needs root — run: ${commands}, then ${apply}`,
  );
}

// The generated half of $HOME (settings.json, codex hooks.json, CLAUDE.md) is RENDERED, not linked:
// each is a function of several declarations plus machine facts, and a symlink can point at only
// one of them. tools/repo/render-home.ts is zero-dependency (it runs before `mise run deps` on a fresh
// machine) and all-or-nothing (a bad input leaves every deployed file as it was).
async function renderHome(ctx: Ctx, fromWorkingCopy: boolean): Step {
  const r = Bun.spawn(
    [process.execPath, join(ctx.dotfiles, "tools/repo/render-home.ts")],
    {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: ctx.home,
        DOTFILES: ctx.dotfiles,
        DOTFILES_RENDER_FROM_WORKING_COPY: fromWorkingCopy ? "1" : "0",
      },
    },
  );
  return (await r.exited) === 0
    ? Result.ok()
    : stop("render-home failed; link:dots did not complete");
}

function plistProgramArguments(xml: string): string[] | undefined {
  const block =
    /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(xml)?.[1];
  if (block === undefined) return undefined;
  return Array.from(
    block.matchAll(/<string>([\s\S]*?)<\/string>/gu),
    ([, value]) =>
      (value ?? "")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&"),
  );
}

function loadedProgramArguments(output: string): string[] | undefined {
  const block = /\barguments\s*=\s*\{([\s\S]*?)\}/u.exec(output)?.[1];
  if (block === undefined) return undefined;
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export async function loadSmartOpenReceiver(
  ctx: Ctx,
  ask: Ask = launchctl,
): Promise<void> {
  if (ctx.os !== "mac") return;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const label = "dotfiles.smart-open-receiver";
  const plist = join(ctx.home, "Library/LaunchAgents", `${label}.plist`);
  const domain = `gui/${uid}`;
  const loaded = await ask(["print", `${domain}/${label}`]);
  const linkChanged = ctx.changedLinks?.has(plist) === true;
  const declared = await Result.tryPromise({
    try: () => readFile(plist, "utf8"),
    catch: fileFailure(plist),
  });
  if (declared.isErr() && declared.error._tag === "FileUnusable") {
    say(`warn: cannot read ${plist}: ${declared.error.message}`);
    return;
  }
  const expected = declared.isOk()
    ? plistProgramArguments(declared.value)
    : undefined;
  const actual = loadedProgramArguments(loaded.out);
  const argumentsChanged =
    loaded.code === 0 &&
    expected !== undefined &&
    (actual === undefined ||
      JSON.stringify(actual) !== JSON.stringify(expected));

  if (loaded.code === 0 && (linkChanged || argumentsChanged)) {
    const bootout = await ask(["bootout", `${domain}/${label}`]);
    if (bootout.code !== 0) {
      say(`warn: launchctl bootout ${label} failed (exit ${bootout.code})`);
      return;
    }
    const r = await ask(["bootstrap", domain, plist]);
    if (r.code === 0) {
      const why = [
        linkChanged ? "plist link target changed" : undefined,
        argumentsChanged ? "program arguments changed" : undefined,
      ]
        .filter((reason) => reason !== undefined)
        .join("; ");
      say(`reloaded: ${label} (launchd; ${why})`);
    } else {
      say(
        `warn: launchctl bootstrap ${label} failed after reload (exit ${r.code})`,
      );
    }
    return;
  }
  if (loaded.code === 0) return;
  const r = await ask(["bootstrap", domain, plist]);
  say(
    r.code === 0
      ? `loaded: ${label} (launchd)`
      : `warn: launchctl bootstrap ${label} failed (exit ${r.code})`,
  );
}

function pruneOne(ctx: Ctx, p: string, retired: boolean): void {
  const target = readLink(p);
  if (target === null || !target.startsWith(`${ctx.dotfiles}/`)) return;
  if (!retired && leads(p)) return;
  const why = retired
    ? "retired: no longer declared (see RETIRED)"
    : "dangling link into the repo";
  if (ctx.mode === "check") {
    drift(ctx, `${p} (${why})`);
    return;
  }
  unlinkSync(p);
  say(`pruned (${why}): ${p}`);
}

export function prune(ctx: Ctx): void {
  for (const rel of PRUNE_DIRS) {
    const dir = join(ctx.home, rel);
    withReachablePath(ctx, dir, () => {
      const names = isDir(dir) ? readdirSync(dir) : [];
      for (const name of names)
        withReachablePath(ctx, join(dir, name), () => {
          pruneOne(ctx, join(dir, name), false);
        });
    });
  }
  for (const rel of RETIRED)
    withReachablePath(ctx, join(ctx.home, rel), () => {
      pruneOne(ctx, join(ctx.home, rel), true);
    });
}

// Every prune decision is "a dangling link whose target starts with <dotfiles>/", so the root must
// be THIS checkout, absolute — a relative or foreign DOTFILES would aim the prune at the wrong tree.
// Checked before anything is touched.
export async function assertRoots(home: string, dotfiles: string): Step {
  if (!isAbsolute(home)) return stop(`HOME is not absolute: "${home}"`);
  if (!isAbsolute(dotfiles))
    return stop(`DOTFILES is not absolute: "${dotfiles}"`);
  return (await exists(join(dotfiles, "tools/repo/link-dots.ts")))
    ? Result.ok()
    : stop(
        `DOTFILES is not a dotfiles checkout (no tools/repo/link-dots.ts): ${dotfiles}`,
      );
}

function detectOs(): Result<Os, LinkRunStopped> {
  if (process.platform === "darwin") return Result.ok("mac");
  if (process.platform !== "linux")
    return stop(`unsupported platform: ${process.platform}`);
  return Result.ok(isWslDistro() ? "wsl" : "linux");
}

export async function linkAll(ctx: Ctx, sshV: string): Promise<void> {
  withReachablePath(ctx, join(ctx.home, ".ssh"), () => {
    ensureSshDir(ctx);
  });
  for (const [when, src, dst] of LINKS) {
    if (src.startsWith("@google-drive/")) continue;
    if (applies(when, ctx.os)) link(ctx, src, join(ctx.home, dst));
  }
  await linkGoogleDrive(ctx);
  withReachablePath(
    ctx,
    join(ctx.home, ".ssh/config.d/smart-open-attach.conf"),
    () => {
      linkSshAttach(ctx, sshV);
    },
  );
  if (ctx.os === "wsl") {
    for (const [src, dst, apply] of ETC_LINKS)
      withReachablePath(ctx, dst, () => {
        linkEtc(ctx, src, dst, apply);
      });
  }
  prune(ctx);
  for (const rel of TOOL_OWNED)
    withReachablePath(ctx, join(ctx.home, rel), () => {
      ensureToolOwned(ctx, join(ctx.home, rel));
    });
}

/** A real file the tool may write; an empty one when missing. Runs after prune, which removes a
 * retired link here first. A foreign symlink is reported, never replaced. */
export function ensureToolOwned(ctx: Ctx, p: string): void {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (st?.isFile() === true) return;
  if (st !== undefined) {
    if (ctx.mode === "check")
      drift(ctx, `${p} (want a real tool-owned file; have ${whatIs(p)})`);
    else
      say(
        `skip (tool-owned path is ${whatIs(p)}, not a file — fix by hand): ${p}`,
      );
    return;
  }
  if (ctx.mode === "check") {
    drift(ctx, `${p} (want a real tool-owned file; have nothing)`);
    return;
  }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, "");
  say(`created (tool-owned, empty): ${p}`);
}

/** Enumerate declared triggers; link existence does not establish deployment history. */
export function captureDeclaredTriggers(ctx: Ctx) {
  if (ctx.os === "mac" || ctx.mode === "check") return Promise.resolve([]);
  return Promise.resolve(
    LINKS.filter(
      ([when, , destination]) =>
        applies(when, ctx.os) &&
        dirname(destination) === ".config/systemd/user" &&
        (destination.endsWith(".timer") || destination.endsWith(".path")),
    ).map(([, source, destination]) => {
      const path = join(ctx.home, destination);
      return {
        unit: destination.slice(destination.lastIndexOf("/") + 1),
        source,
        path,
      };
    }),
  );
}

const refusedBy = (
  args: string[],
  { code, out }: { code: number; out: string },
) =>
  stop(
    `systemctl --user ${args.join(" ")} failed (exit ${code}): ${out === "" ? "no output" : out}; ${REPAIR}`,
  );

async function told(ask: Ask, args: string[]): Step {
  const answer = await ask(args);
  return answer.code === 0 ? Result.ok() : refusedBy(args, answer);
}

/** Enable declared triggers; recorded starts preserve subsequent intentional stops. */
export async function deployDeclaredTriggers(
  ctx: Ctx,
  triggers: Awaited<ReturnType<typeof captureDeclaredTriggers>>,
  ask: Ask = systemctl,
  available?: boolean,
  report: (line: string) => void = say,
): Step {
  if (ctx.os === "mac" || ctx.mode === "check") return Result.ok();
  if (!(available ?? (await hasSystemd()))) return Result.ok();
  const recordPath = join(
    ctx.stateHome ?? join(ctx.home, ".local/state"),
    "dotfiles/deploy-started-triggers.json",
  );
  const record = await Result.tryPromise({
    try: () => Bun.file(recordPath).text(),
    catch: fileFailure(recordPath),
  });
  const started = new Set<string>();
  if (record.isOk()) {
    const parsed = jsonOf(z.array(z.string())).safeParse(record.value);
    if (!parsed.success)
      return stop(`invalid deploy start record: ${recordPath}`);
    for (const unit of parsed.data) started.add(unit);
  } else if (record.error._tag === "FileUnusable") {
    return stop(`cannot read ${recordPath}: ${record.error.message}`);
  }
  const save = async (): Step =>
    (
      await Result.tryPromise({
        try: async () => {
          await mkdir(dirname(recordPath), { recursive: true });
          const temp = `${recordPath}.${randomUUID()}.tmp`;
          await Bun.write(
            temp,
            `${JSON.stringify([...started].toSorted())}\n`,
            { mode: 0o600 },
          );
          await rename(temp, recordPath);
        },
        catch: fileFailure(recordPath),
      })
    ).mapError(
      ({ message }) =>
        new LinkRunStopped({
          message: `cannot save ${recordPath}: ${message}`,
        }),
    );
  const reloaded = await told(ask, ["daemon-reload"]);
  if (reloaded.isErr()) return reloaded;
  const inactive: typeof triggers = [];
  for (const trigger of triggers) {
    const linked = await declaredLink(ctx, trigger.path, trigger.source);
    if (linked.isErr()) return Result.err(linked.error);
    const enabled = await told(ask, ["enable", trigger.unit]);
    if (enabled.isErr()) return enabled;
    const active = await ask(["is-active", trigger.unit]);
    if (active.code === 0) {
      // Bootstrap existing installations before any starts; later stops stay stopped.
      started.add(trigger.unit);
      continue;
    }
    if (active.code !== 3)
      return refusedBy(["is-active", trigger.unit], active);
    inactive.push(trigger);
  }
  const seeded = await save();
  if (seeded.isErr()) return seeded;
  for (const trigger of inactive) {
    if (started.has(trigger.unit)) {
      report(
        `left inactive: ${trigger.unit} (previously started; user stop preserved)`,
      );
      continue;
    }
    const start = await told(ask, ["start", trigger.unit]);
    if (start.isErr()) return start;
    started.add(trigger.unit);
    const saved = await save();
    if (saved.isErr()) return saved;
    report(`started: ${trigger.unit} (first deploy start)`);
  }
  return Result.ok();
}

/** Timers of one owner. `retired` units may still be loaded after linkAll removed their links, so they are stopped. */
type TimerOwner = {
  name: string;
  units: readonly string[];
  retired: readonly string[];
  cadence: string;
};
export const WS_GC: TimerOwner = {
  name: "ws-gc",
  units: ["ws-gc.service", "ws-gc.timer"],
  retired: [],
  cadence: "once a night",
};
export const GPU_SAMPLER: TimerOwner = {
  name: "gpu-sampler",
  units: ["gpu-sampler.service", "gpu-sampler.timer"],
  retired: [],
  cadence: "60s after completion and after boot",
};
export const STATUSLINE: TimerOwner = {
  name: "statusline owners",
  units: [
    "statusline-sampler.service",
    "statusline-sampler.timer",
    "agx-doctor.service",
    "agx-doctor.timer",
  ],
  retired: ["agx-doctor.path", "gpu-stall-notify.path"],
  cadence: "20s and 60s after completion",
};

/** Enable an owner's linked timers; activation belongs to deployDeclaredTriggers. */
export async function deployTimers(
  ctx: Ctx,
  owner: TimerOwner,
  ask: Ask = systemctl,
  available?: boolean,
): Step {
  if (ctx.os === "mac" || ctx.mode === "check") return Result.ok();
  if (!(available ?? (await hasSystemd()))) {
    say(`skip: ${owner.name} (no systemd on this host)`);
    return Result.ok();
  }
  for (const unit of owner.units) {
    const linked = await declaredLink(
      ctx,
      join(ctx.home, ".config/systemd/user", unit),
    );
    if (linked.isErr()) return Result.err(linked.error);
  }
  // Inspected before daemon-reload, so an active private-file watch is stopped too. RETIRED removed its links;
  // `disable --now` would fail, because its source no longer exists.
  const stops: string[][] = [];
  for (const unit of owner.retired) {
    const show = [
      "show",
      unit,
      "--property=LoadState",
      "--property=ActiveState",
    ];
    const old = await ask(show);
    if (old.code !== 0) return refusedBy(show, old);
    const lines = old.out.split("\n");
    if (
      !lines.includes("LoadState=not-found") ||
      !lines.includes("ActiveState=inactive")
    )
      stops.push(["stop", unit]);
  }
  const timers = owner.units.filter((unit) => unit.endsWith(".timer"));
  for (const args of [
    ...stops,
    ["daemon-reload"],
    ...timers.map((timer) => ["enable", timer]),
  ]) {
    const done = await told(ask, args);
    if (done.isErr()) return done;
  }
  say(`enabled: ${timers.join(", ")} (${owner.cadence})`);
  return Result.ok();
}

/** Load a linked launchd agent, again when its definition changed. */
export async function deployMacAgent(
  ctx: Ctx,
  name: string,
  ask: Ask = launchctl,
): Step {
  if (ctx.mode === "check") return Result.ok();
  const plist = join(ctx.home, `Library/LaunchAgents/${name}.plist`);
  const linked = await declaredLink(ctx, plist);
  if (linked.isErr()) return Result.err(linked.error);
  const domain = `gui/${process.getuid?.()}`;
  const label = `${domain}/${name}`;
  const hash = createHash("sha256")
    .update(new Uint8Array(await Bun.file(linked.value).arrayBuffer()))
    .digest("hex");
  const state = join(
    ctx.stateHome ?? join(ctx.home, ".local/state"),
    "dotfiles/launchd",
    `${name}.sha256`,
  );
  const loaded = await ask(["print", label]);
  const recorded = (await exists(state))
    ? (await readFile(state, "utf8")).trim()
    : undefined;
  if (loaded.code === 0 && recorded === hash) return Result.ok();
  await mkdir(dirname(state), { recursive: true });
  const writeState = async (value: string) => {
    const temporary = `${state}.${randomUUID()}.tmp`;
    await Bun.write(temporary, value);
    await rename(temporary, state);
  };
  // Invalidate before changing launchd so an interrupted reload cannot certify old state.
  await writeState("");
  if (loaded.code === 0) {
    const stopped = await ask(["bootout", label]);
    if (stopped.code !== 0)
      return stop(`launchctl bootout failed: ${stopped.out}; ${REPAIR}`);
  }
  let result = await ask(["bootstrap", domain, plist]);
  if (result.code !== 0 && /Bootstrap failed:\s*5\b/u.test(result.out))
    result = await ask(["bootstrap", domain, plist]);
  if (result.code !== 0)
    return stop(`launchctl bootstrap failed: ${result.out}; ${REPAIR}`);
  await writeState(`${hash}\n`);
  say(`loaded: ${name} launchd agent`);
  return Result.ok();
}

const USAGE = "Usage: bun tools/repo/link-dots.ts [--force | --check]";

async function main(): Promise<
  Result<
    number,
    LinkRefused | LinkRunStopped | DaemonNotDeployed | RenderSourceRefused
  >
> {
  const parsed = cli({
    name: "link-dots.ts",
    strictFlags: true,

    parameters: [],
    help: {
      description:
        "Create the dotfile symlinks this repo declares (SAFE by default).",
    },
    flags: {
      fromWorkingCopy: {
        type: Boolean,
        default: false,
        description:
          "explicitly render local working-copy inputs (refused during deploy)",
      },
      force: {
        type: Boolean,
        default: false,
        description: "replace a regular file with its symlink",
      },
      check: {
        type: Boolean,
        default: false,
        description: "read-only: print drift, exit 1 if any",
      },
    },
  });
  if (parsed._.length > 0)
    return stop(`unexpected positional argument: ${parsed._[0]}\n${USAGE}`);
  if (parsed.flags.force && parsed.flags.check)
    return stop(`--force and --check are mutually exclusive\n${USAGE}`);
  const home = process.env["HOME"] ?? homedir();
  // Empty counts as unset. Resolve the declaring checkout from the script, including workspaces.
  const envDotfiles = process.env["DOTFILES"];
  const mode: Mode = parsed.flags.check ? "check" : "safe";
  const detectedOs = detectOs();
  if (detectedOs.isErr()) return Result.err(detectedOs.error);
  const ctx: Ctx = {
    home,
    dotfiles:
      envDotfiles === undefined || envDotfiles === "" ? REPO_ROOT : envDotfiles,
    os: detectedOs.value,
    mode: parsed.flags.force ? "force" : mode,
    drift: [],
    changedLinks: new Set(),
    ...(process.env["XDG_STATE_HOME"] === undefined ||
    process.env["XDG_STATE_HOME"] === ""
      ? {}
      : { stateHome: process.env["XDG_STATE_HOME"] }),
  };
  const roots = await assertRoots(ctx.home, ctx.dotfiles);
  if (roots.isErr()) return Result.err(roots.error);
  if (ctx.mode !== "check") {
    const refused = await renderRefusal(
      ctx.dotfiles,
      parsed.flags.fromWorkingCopy,
      process.env["DOTFILES_RENDER_REV"],
    );
    if (refused.isErr()) return Result.err(refused.error);
  }
  const triggers = await captureDeclaredTriggers(ctx);
  await linkAll(ctx, await sshVersion());
  const [refusedLink] = ctx.failures ?? [];
  if (refusedLink !== undefined) return Result.err(refusedLink);
  if (ctx.mode === "check") {
    say(`check: ${ctx.drift.length} drift(s)`);
    return Result.ok(ctx.drift.length > 0 ? 1 : 0);
  }
  const mac = ctx.os === "mac";
  for (const step of [
    () => renderHome(ctx, parsed.flags.fromWorkingCopy),
    ...[WS_GC, GPU_SAMPLER, STATUSLINE].map(
      (owner) => () => deployTimers(ctx, owner),
    ),
    ...(mac ? ["statusline-sampler", "agent-cpu"] : []).map(
      (name) => () => deployMacAgent(ctx, name),
    ),
    () => deployCccDaemon(ctx),
    () => deployDeclaredTriggers(ctx, triggers),
  ]) {
    const done = await step();
    if (done.isErr()) return Result.err(done.error);
  }
  if (mac) await loadSmartOpenReceiver(ctx);
  const skipped = ctx.unreachable?.size ?? 0;
  say(skipped === 0 ? "done." : `done with ${skipped} unreachable path(s).`);
  return Result.ok(skipped > 0 ? 1 : 0);
}

if (import.meta.main) await entry(main);
