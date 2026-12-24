import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { run } from "@dotfiles/shared/src/program.ts";
import { exists, lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import {
  collectProcesses,
  resolveProcRoot,
  type OpenPaths,
} from "#src/lib/procs.ts";

export type ProtectionOptions = {
  /** Override external Homebrew discovery for isolated fixtures. */
  brewPrefix?: string | null | undefined;
  ownerTarget?: string | undefined;
  home?: string | undefined;
  repoRoots?: string[] | undefined;
  protectedPaths?: string[] | undefined;
  procDir?: string | undefined;
  ignoreUnreadableProcs?: readonly string[] | undefined;
  /** A stage-wide process snapshot; omitted means a fresh /proc scan per call. */
  processes?: { openPaths: (path: string) => OpenPaths } | undefined;
};

let brewPrefix: ReturnType<typeof askBrewPrefix> | undefined;
async function askBrewPrefix() {
  const brew = await run(["brew", "--prefix"], { timeoutMs: 30_000 });
  if (brew.isErr())
    return brew.error._tag === "ProgramAbsent"
      ? Result.ok(null)
      : Result.err(brew.error);
  const prefix = brew.value.stdout.trim();
  return Result.ok(isAbsolute(prefix) ? resolve(prefix) : null);
}
function brewPrefixOnce() {
  brewPrefix ??= askBrewPrefix();
  return brewPrefix;
}

const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(`${root}/`);
const normalized = (path: string): string => resolve(path);
// A link that leads nowhere protects its own path; one that cannot be followed leaves the roots unknown.
const real = async (path: string) => {
  const followed = await Result.tryPromise({
    try: () => realpath(path),
    catch: fileFailure(path),
  });
  if (followed.isOk()) return Result.ok(followed.value);
  return followed.error._tag === "FileAbsent"
    ? Result.ok(normalized(path))
    : Result.err(followed.error);
};

async function repoRoots(configured: string[], home: string) {
  const roots: string[] = [];
  for (const entry of configured) {
    const path = entry.replace(/^~(?=\/|$)/u, home);
    if (!path.includes("*")) {
      roots.push(normalized(path));
      continue;
    }
    const prefix = path.slice(0, path.indexOf("*"));
    const parent = dirname(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix);
    const entries = await Result.tryPromise({
      try: () => readdir(parent, { withFileTypes: true }),
      catch: fileFailure(parent),
    });
    if (entries.isOk())
      roots.push(
        ...entries.value
          .filter((item) => item.isDirectory())
          .map((item) => join(parent, item.name)),
      );
    else if (entries.error._tag === "FileUnusable")
      return Result.err(entries.error);
  }
  return Result.ok(roots);
}

async function entryAt(path: string) {
  const found = await Result.tryPromise({
    try: () => lstat(path),
    catch: fileFailure(path),
  });
  if (found.isOk()) return Result.ok(found.value);
  return found.error._tag === "FileAbsent"
    ? Result.ok(null)
    : Result.err(found.error);
}

async function linksInDir(dir: string) {
  const entries = await Result.tryPromise({
    try: () => readdir(dir),
    catch: fileFailure(dir),
  });
  if (entries.isErr())
    return entries.error._tag === "FileAbsent"
      ? Result.ok([])
      : Result.err(entries.error);
  const links: string[] = [];
  for (const name of entries.value) {
    const link = join(dir, name);
    const stat = await entryAt(link);
    if (stat.isErr()) return Result.err(stat.error);
    if (stat.value?.isSymbolicLink() !== true) continue;
    const target = await real(link);
    if (target.isErr()) return Result.err(target.error);
    links.push(target.value);
  }
  return Result.ok(links);
}

async function linkResolvedRoots(home: string) {
  const roots: string[] = [];
  for (const dir of [`${home}/.bun/bin`, `${home}/.local/bin`]) {
    const links = await linksInDir(dir);
    if (links.isErr()) return links;
    roots.push(...links.value);
  }
  return Result.ok(roots);
}

async function repoEnvironmentProtection(
  path: string,
  root: string,
): Promise<string | null> {
  if (within(root, path)) {
    const children = [".venv", "node_modules"].map((name) => join(root, name));
    const present = await Promise.all(children.map((child) => exists(child)));
    if (
      children.some(
        (child, index) => present[index] === true && within(child, path),
      )
    )
      return "project environment or dependencies belong to repo";
  }
  if (within(path, root)) {
    const relative = path.slice(root.length).replace(/^\//u, "").split("/");
    if (relative.some((part) => part === ".venv" || part === "node_modules"))
      return "project environment or dependencies belong to repo";
  }
  return null;
}

async function repoProtection(
  path: string,
  roots: string[],
): Promise<string | null> {
  for (const root of roots) {
    const reason = await repoEnvironmentProtection(path, root);
    if (reason !== null) return reason;
  }
  return null;
}

// Home- and config-derived root lists (symlink targets of the bin dirs, expanded repo roots) are
// read from disk. Under a stage's one process snapshot they are read once per stage, not once per
// candidate; without a snapshot every call reads fresh.
const stageRootLists = new WeakMap<
  object,
  Map<string, ReturnType<typeof repoRoots>>
>();
function perStage(
  snapshot: object | undefined,
  key: string,
  compute: () => ReturnType<typeof repoRoots>,
): ReturnType<typeof repoRoots> {
  if (snapshot === undefined) return compute();
  const lists =
    stageRootLists.get(snapshot) ??
    new Map<string, ReturnType<typeof repoRoots>>();
  stageRootLists.set(snapshot, lists);
  const known = lists.get(key);
  if (known !== undefined) return known;
  const fresh = compute();
  lists.set(key, fresh);
  return fresh;
}

export async function protectedReason(
  candidate: string,
  options: ProtectionOptions = {},
): Promise<string | null> {
  const path = normalized(candidate);
  const home = options.home ?? process.env["HOME"] ?? homedir();
  const homePath = normalized(home);
  const rustupToolchains = normalized(`${homePath}/.rustup/toolchains`);
  const protectedRoots = [
    `${homePath}/.bun/install/global`,
    `${homePath}/.bun/bin`,
    `${homePath}/.local/share/mise/installs`,
    `${homePath}/.local/share/mise/shims`,
    `${homePath}/.cargo/bin`,
    rustupToolchains,
    `${homePath}/.local/bin`,
    `${homePath}/.juliaup`,
    ...(options.protectedPaths ?? []).map((item) =>
      item.replace(/^~(?=\/|$)/u, homePath),
    ),
  ].map((root) => normalized(root));
  if (options.ownerTarget === "toolchains") {
    const withoutToolchains = protectedRoots.filter(
      (root) => root !== rustupToolchains,
    );
    protectedRoots.splice(0, protectedRoots.length, ...withoutToolchains);
  }
  const cleanOwnedRoots = [
    `${homePath}/.bun/install/cache`,
    `${homePath}/.npm/_cacache`,
    `${homePath}/.pnpm-store`,
    `${homePath}/.cache/uv`,
    `${homePath}/.cache/pip`,
    `${homePath}/.cargo/registry/src`,
    `${homePath}/.cargo/registry/cache`,
    `${homePath}/.cargo/git/checkouts`,
    `${homePath}/.julia`,
  ].map((root) => normalized(root));
  if (
    options.ownerTarget !== "clean" &&
    options.ownerTarget !== "delete" &&
    cleanOwnedRoots.some((root) => within(path, root) || within(root, path))
  )
    return "owned by clean target";
  if (
    options.ownerTarget !== "rust" &&
    options.ownerTarget !== "delete" &&
    path.split("/").includes("target")
  )
    return "owned by rust target";
  if (options.ownerTarget !== "rust" && options.ownerTarget !== "delete") {
    const target = await entryAt(join(path, "target"));
    if (target.isErr())
      return `cannot look for a Rust target: ${target.error.message}`;
    if (target.value?.isDirectory() === true)
      return "contains Rust target owned by rust target";
  }

  const prefix =
    options.brewPrefix === undefined
      ? await brewPrefixOnce()
      : Result.ok(options.brewPrefix);
  if (prefix.isErr())
    return `Homebrew prefix is unknown: ${prefix.error.message}`;
  if (prefix.value !== null) protectedRoots.push(prefix.value);
  if (protectedRoots.some((root) => within(path, root) || within(root, path)))
    return "tool installation root";
  if (options.ownerTarget === "toolchains" && path === rustupToolchains)
    return "tool installation root";
  const linked = await perStage(options.processes, `links:${homePath}`, () =>
    linkResolvedRoots(homePath),
  );
  if (linked.isErr())
    return `tool bin links are unknown: ${linked.error.message}`;
  if (linked.value.some((root) => within(path, root) || within(root, path)))
    return "resolves into tool bin symlink";

  const repos = await perStage(
    options.processes,
    `repos:${homePath}:${JSON.stringify(options.repoRoots ?? [])}`,
    () => repoRoots(options.repoRoots ?? [], homePath),
  );
  if (repos.isErr()) return `repo roots are unknown: ${repos.error.message}`;
  const repoRule = await repoProtection(path, repos.value);
  if (repoRule !== null) return repoRule;
  const processes = (
    options.processes ??
    collectProcesses({
      procRoot: resolveProcRoot(options.procDir),
      ignoreUnreadableProcs: options.ignoreUnreadableProcs ?? [],
    })
  ).openPaths(path);
  if (processes.unknown.length > 0) return "process paths are unknown";
  if (
    processes.open.some(
      ({ path: processPath, via }) =>
        via === "exe" &&
        (within(processPath, path) || within(path, processPath)),
    )
  )
    return "contains a running process executable";
  if (
    processes.open.some(
      ({ path: processPath, via }) =>
        via === "cwd" && within(processPath, path),
    )
  )
    return "contains a running process cwd";
  if (
    processes.open.some(
      ({ path: processPath, via }) =>
        (via.startsWith("fd/") || via === "maps") && within(processPath, path),
    )
  )
    return "contains a running process open or mapped file";
  return null;
}
