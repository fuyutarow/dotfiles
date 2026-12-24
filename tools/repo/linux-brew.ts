// Linuxbrew installation and conservative retirement of the old dotfiles downloader links.
// Never removes mise installs or changes processes: existing jobs can keep their original executable/PATH.

import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  symlink,
  unlink,
} from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { $ } from "bun";
import { LINUXBREW } from "#root/core-tools.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import {
  exists,
  fileFailure,
  type FileFailure,
} from "@dotfiles/shared/src/files.ts";

/** What a call on `path` gave; one that cannot be looked at is said, and gives `otherwise` like one not there. */
async function readOr<T>(
  path: string,
  read: () => Promise<T>,
  otherwise: T,
): Promise<T> {
  return (
    await Result.tryPromise({ try: read, catch: fileFailure(path) })
  ).match({
    ok: (value) => value,
    err: (error) => {
      if (error._tag === "FileUnusable")
        process.stderr.write(`WARN ${error.message}\n`);
      return otherwise;
    },
  });
}

/**
 * The kernel hides ssh-agent, `systemd --user` and (sd-pam) from their own user in every login, so a process
 * that may not be read cannot block the retirement, or nothing would ever be retired.
 */
const hidden = (error: FileFailure): boolean =>
  error._tag === "FileAbsent" ||
  ["EACCES", "EPERM", "ESRCH"].includes(error.code);

/** Cap the installer itself, so Go also sees two CPUs instead of the shared host's full count. */
export function buildCpuList(allowed: string): string {
  if (allowed.trim() === "") return "";
  const cpus: string[] = [];
  for (const span of allowed.split(",")) {
    const [first, last] = span.split("-").map(Number);
    if (first === undefined || !Number.isInteger(first) || first < 0) continue;
    cpus.push(String(first));
    if (last !== undefined && last > first) cpus.push(String(first + 1));
    if (cpus.length >= 2) break;
  }
  return cpus.slice(0, 2).join(",");
}

export async function bundleCore(
  prefix: string,
  root: string,
  inherited: NodeJS.ProcessEnv,
  say: (line: string) => void,
): Promise<number> {
  // Private scratch on the system filesystem keeps downloads/builds out of shared HOME quotas.
  const scratch = await mkdtemp("/var/tmp/dotfiles-linuxbrew-");
  await mkdir(join(scratch, "cache"));
  await mkdir(join(scratch, "tmp"));
  const status = await Bun.file("/proc/self/status").text();
  const cpus = buildCpuList(
    /^Cpus_allowed_list:\s*([\d,-]+)/mu.exec(status)?.[1] ?? "",
  );
  const taskset = Bun.which("taskset");
  const launcher = taskset !== null && cpus !== "" ? [taskset, "-c", cpus] : [];
  const env = {
    ...inherited,
    HOMEBREW_CACHE: join(scratch, "cache"),
    HOMEBREW_TEMP: join(scratch, "tmp"),
    HOMEBREW_MAKE_JOBS: "2",
    GOMAXPROCS: "2",
    GOFLAGS: "-p=2",
    HOMEBREW_DISPLAY_INSTALL_TIMES: "1",
    HOMEBREW_NO_ASK: "1",
  };
  say(
    `Homebrew scratch: ${scratch}; installer CPU affinity: ${cpus === "" ? "unavailable" : cpus}; Make/Go workers: 2`,
  );
  const started = performance.now();
  // Native finite bound, generous for owner-authorized source builds. Keep scratch on failure.
  const proc = Bun.spawn(
    [
      ...launcher,
      join(prefix, "bin/brew"),
      "bundle",
      "--verbose",
      `--file=${join(root, "Brewfile.core")}`,
    ],
    {
      cwd: root,
      env,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      timeout: 43_200_000,
    },
  );
  const code = await proc.exited;
  say(
    `Homebrew bundle/build elapsed: ${((performance.now() - started) / 1000).toFixed(1)} seconds; exit ${code}`,
  );
  if (code === 0) await rm(scratch, { recursive: true, force: true });
  else
    say(
      `failed; scratch retained at ${scratch}; legacy links remain untouched`,
    );
  return code;
}

export async function installLinuxbrew(
  prefix: string,
  say: (line: string) => void,
): Promise<void> {
  if (await Bun.file(join(prefix, "bin/brew")).exists()) return;
  if (prefix !== LINUXBREW) {
    say(
      `bootstrap: declared user prefix ${prefix}, no sudo; source builds permitted`,
    );
    await mkdir(join(prefix, "bin"), { recursive: true });
    // Homebrew's manual install layout. The official shell installer limits path length, so
    // long shared-host HOME paths use the documented Git checkout layout instead.
    const cloned = await exists(join(prefix, "Homebrew/.git"));
    if (!cloned)
      await $`git clone https://github.com/Homebrew/brew ${join(prefix, "Homebrew")}`;
    await symlink("../Homebrew/bin/brew", join(prefix, "bin/brew"));
    await $`${prefix}/bin/brew --version`;
    return;
  }
  say(
    "bootstrap: sudo once for prerequisites and standard prefix; Homebrew runs as this user",
  );
  await $`sudo -n true`;
  await $`sudo -n apt-get update -qq`;
  await $`sudo -n apt-get install -y build-essential procps curl file git`;
  // The official installer uses sudo only to prepare the prefix; it does not run brew as root.
  const installer =
    await $`curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh`.text();
  await $`bash -c ${installer}`.env({ ...process.env, NONINTERACTIVE: "1" });
}

const textOf = (path: string): Promise<string> => Bun.file(path).text();

export async function legacyPathUsers(
  home: string,
  ownPid: number,
  prefix: string,
  procRoot = "/proc",
): Promise<string[]> {
  const entries = await Result.tryPromise({
    try: () => readdir(procRoot),
    catch: fileFailure(procRoot),
  });
  if (entries.isErr())
    return [
      `/proc unavailable; cannot prove legacy PATH unused: ${entries.error.message}`,
    ];
  const real = await Result.tryPromise({
    try: () => realpath(home),
    catch: fileFailure(home),
  });
  // A second spelling of HOME that cannot be resolved could hide a user of it.
  if (real.isErr() && real.error._tag === "FileUnusable")
    return [`cannot resolve ${home}: ${real.error.message}`];
  const users: string[] = [];
  const homes = [...new Set([home, real.unwrapOr(home)])];
  const runtimes = homes.map(
    (directory) => join(directory, ".local/share/mise/installs") + "/",
  );
  const unread: string[] = [];
  for (const pid of entries.value
    .filter((name) => /^\d+$/u.test(name) && Number(name) !== ownPid)
    .toSorted((a, b) => Number(a) - Number(b))) {
    const directory = join(procRoot, pid);
    const look = async (
      name: string,
      read: (path: string) => Promise<string>,
    ): Promise<string> => {
      const path = join(directory, name);
      return (
        await Result.tryPromise({
          try: () => read(path),
          catch: fileFailure(path),
        })
      ).match({
        ok: (text) => text,
        err: (error) => {
          if (!hidden(error)) users.push(`${pid}: ${error.message}`);
          else if (error._tag === "FileUnusable") unread.push(path);
          return "";
        },
      });
    };
    const environment = await look("environ", textOf);
    const exe = await look("exe", (path) => readlink(path));
    const maps = await look("maps", textOf);
    if (
      runtimes.some(
        (runtime) => exe.startsWith(runtime) || maps.includes(runtime),
      )
    ) {
      users.push(`${pid}: executable/mappings use mise runtime`);
      continue;
    }
    const path = environment
      .split("\0")
      .find((item) => item.startsWith("PATH="))
      ?.slice(5);
    if (path === undefined) continue;
    const parts = path.split(":");
    const legacy = parts.findIndex((part) =>
      homes.some(
        (taskHome) =>
          part === join(taskHome, ".local/bin") ||
          part === join(taskHome, ".local/share/dotfiles/runtime/bin"),
      ),
    );
    const brew = parts.indexOf(join(prefix, "bin"));
    if (legacy >= 0 && (brew < 0 || legacy < brew))
      users.push(`${pid}: inherited legacy PATH`);
  }
  if (unread.length > 0)
    process.stderr.write(
      `WARN ${unread.length} process files may not be read; their PATH is unchecked\n`,
    );
  return users;
}

export async function legacyLinks(
  home: string,
  root: string,
  prefix: string,
): Promise<string[]> {
  const links: string[] = [];
  const directories = [
    join(home, ".local/bin"),
    join(home, ".local/share/dotfiles/runtime/bin"),
  ];
  const paths = (
    await Promise.all(
      directories.map(async (directory) => {
        // Nothing is listed from a folder that cannot be read, so nothing in it is removed.
        const entries = await readOr(directory, () => readdir(directory), []);
        return entries.map((name) => join(directory, name));
      }),
    )
  ).flat();
  for (const path of paths) {
    if (await isReplacedLegacyLink(path, home, root, prefix)) links.push(path);
  }
  return links;
}

async function isReplacedLegacyLink(
  path: string,
  home: string,
  root: string,
  prefix: string,
): Promise<boolean> {
  if (!(await lstat(path)).isSymbolicLink()) return false;
  const directory = dirname(resolve(path));
  const name = path.split("/").at(-1) ?? "";
  // Every fallback below leaves the link unmatched, so it stays.
  const target = resolve(
    directory,
    await readOr(path, () => readlink(path), ""),
  );
  const homes = [
    ...new Set([home, await readOr(home, () => realpath(home), home)]),
  ];
  const ours =
    homes.some((taskHome) =>
      target.startsWith(join(taskHome, ".local/share/mise/installs") + "/"),
    ) ||
    target === join(root, "tools/repo/bun-exec.sh") ||
    (directory.endsWith("dotfiles/runtime/bin") &&
      homes.some((taskHome) =>
        target.startsWith(join(taskHome, ".cargo/bin") + "/"),
      ));
  // Agent CLIs and cargo packages without a brew replacement remain untouched.
  const replacements = [
    join(prefix, "bin", name),
    join(prefix, "opt/rustup/bin", name),
  ];
  let replacement = false;
  for (const candidate of replacements) {
    if (Bun.which(candidate) === null) continue;
    const candidatePath = await readOr(
      candidate,
      () => realpath(candidate),
      "",
    );
    const prefixPath = await readOr(prefix, () => realpath(prefix), prefix);
    if (candidatePath.startsWith(`${prefixPath}/`)) replacement = true;
  }
  return ours && replacement;
}

export async function removeLegacyLinks(
  links: readonly string[],
  home: string,
): Promise<void> {
  for (const link of links) await unlink(link);
  const runtime = join(home, ".local/share/dotfiles/runtime/bin");
  // Only a folder seen to be empty goes.
  const entries = await readOr(runtime, () => readdir(runtime), null);
  if (entries !== null && entries.length === 0) await rmdir(runtime);
}
