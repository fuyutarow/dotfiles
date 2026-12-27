// `mise run test:fresh` — does an empty Linux machine become a working one through
// tools/repo/bootstrap-linux.sh? Builds tools/repo/fresh-machine/Dockerfile from the files jj tracks in
// this checkout (uncommitted edits included), so an init change is tried before it is pushed.
//
// With `-- --repo <checkout> [--task <task>]` it asks the same of another repository: do the first code block of its README, run
// as it stands, and then the task (check) succeed where nothing but curl is installed? The files are those of its alpha on the remote,
// as last fetched: what a new machine would get, whatever lies in the checkout.
//
// Not part of `test`: the build installs the core packages from nothing and takes many
// minutes. Run it when the init path changes. A container cannot show systemd user units, /etc
// links, the login shell or WSL's services; a pass here does not cover those.
// Exit: 0 the image built · 1 the bootstrap failed (its output says where) · 2 no runner, too little memory, or usage.
import { ending } from "@dotfiles/shared/src/program.ts";
import { exists } from "@dotfiles/shared/src/files.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

/** A command the build needs to read its input (tracked files, a Windows path) exited nonzero. */
export class ContextInputUnreadable extends TaggedError(
  "ContextInputUnreadable",
)<{
  message: string;
}> {}

const say = (line: string): void => {
  process.stdout.write(`test:fresh: ${line}\n`);
};

async function capture(argv: string[], cwd: string) {
  const { code, stdout, stderr } = await ending(argv, {
    cwd,
    timeoutMs: 60_000,
  });
  return code === 0
    ? Result.ok(stdout)
    : Result.err(
        new ContextInputUnreadable({
          message: `${argv.join(" ")} exited ${code}: ${stderr.trim()}`,
        }),
      );
}

/**
 * The virtual machine of wslc may take half of the memory of Windows when nothing limits it: 13.5 GB of it on 2026-12-26, which left
 * Windows 0.9. It takes these values when it starts.
 */
const WSLC_MEMORY_MB = 4096;
const WSLC_SETTINGS = `# Written by mise run test:fresh of dotfiles, the only user of wslc on this machine.
session:
  cpuCount: 4
  memorySize: ${WSLC_MEMORY_MB}MB
  maxStorageSize: 60GB
`;
/** Its limit, and 2 GB that stay free for Windows. */
const WINDOWS_FREE_MB_MIN = WSLC_MEMORY_MB + 2048;
const Measured = z.object({ windows_available_mb: z.number().nullable() });

/** The free memory of Windows as the timer wsl-capacity-recover measured it within the last minutes. */
async function windowsFreeMb(): Promise<number | undefined> {
  const file = Bun.file(
    join(homedir(), ".local/state/wsl-capacity-recover/latest-verdict.json"),
  );
  if (!(await file.exists())) return undefined;
  const measured = jsonOf(Measured).safeParse(await file.text());
  return measured.success
    ? (measured.data.windows_available_mb ?? undefined)
    : undefined;
}

/** The disk of wslc never shrinks: on 2026-12-26 it held 55.6 GB of C: after the last image had gone. */
const REMOVE_DISK = String.raw`Remove-Item -Force "$env:LOCALAPPDATA\wslc\sessions\wslc-cli-$env:USERNAME\storage.vhdx"`;

const run = (...argv: string[]) =>
  ending(argv, { cwd: REPO_ROOT, timeoutMs: 60_000 });

/** Limits the virtual machine of wslc, and ends one that started without the limit. */
async function limitWslc(): Promise<Result<undefined, ContextInputUnreadable>> {
  const folder = await capture(
    [
      "powershell.exe",
      "-NoProfile",
      "-Command",
      'Write-Output "$env:LOCALAPPDATA\\wslc\\settings.yaml"',
    ],
    REPO_ROOT,
  );
  if (folder.isErr()) return Result.err(folder.error);
  const path = await capture(["wslpath", "-u", folder.value.trim()], REPO_ROOT);
  if (path.isErr()) return Result.err(path.error);
  const settings = Bun.file(path.value.trim());
  if ((await settings.exists()) && (await settings.text()) === WSLC_SETTINGS)
    return Result.ok(undefined);
  await Bun.write(settings, WSLC_SETTINGS);
  await run("wslc.exe", "system", "session", "terminate");
  return Result.ok(undefined);
}

/** Give Windows its memory and disk back: the machine of wslc and its disk stay until someone removes them. */
async function endWslc(): Promise<void> {
  await run("wslc.exe", "rmi", "dotfiles-fresh");
  const kept = await Promise.all(
    [["images"], ["ps", "-a"], ["volume", "ls"]].map((words) =>
      run("wslc.exe", ...words, "-q"),
    ),
  );
  await run("wslc.exe", "system", "session", "terminate");
  const isEmpty = kept.every(
    ({ code, stdout }) =>
      code === 0 && stdout.replaceAll("\0", "").trim() === "",
  );
  if (!isEmpty) {
    say(
      "the disk of wslc stays: something else is in it, or it did not answer",
    );
    return;
  }
  const removed = await run(
    "powershell.exe",
    "-NoProfile",
    "-Command",
    REMOVE_DISK,
  );
  if (removed.code !== 0)
    say(`the disk of wslc stays: ${removed.stderr.trim()}`);
}

/** The first code block of a README and the repository that it fetches. */
export function startOf(
  readme: string,
): { block: string; url: string; name: string } | undefined {
  const block = /^`{3}\w*\n([\s\S]*?)\n`{3}$/mu.exec(readme)?.[1];
  const [, url, name] =
    /--from (\S+\/([\w.-]+)\.git) /u.exec(block ?? "") ?? [];
  return block === undefined || url === undefined || name === undefined
    ? undefined
    : { block, url, name };
}

/** Copies the files that jj tracks in this checkout, as they lie there, edits included; returns how many. */
async function copyTracked(
  source: string,
  seed: string,
): Promise<Result<number, ContextInputUnreadable>> {
  const tracked = await capture(
    ["jj", "file", "list", "-T", 'path ++ "\\0"'],
    source,
  );
  if (tracked.isErr()) return Result.err(tracked.error);
  const paths = tracked.value.split("\0").filter(Boolean);
  for (const path of paths) {
    const target = join(seed, path);
    await mkdir(dirname(target), { recursive: true });
    // A tracked path deleted in the working copy is simply absent from the seed.
    if (!(await exists(join(source, path)))) continue;
    // Tracked symlinks are copied as their targets: wslc sends the context through a Windows share
    // that cannot read a link ("readlink …: function not implemented").
    await cp(join(source, path), target, {
      dereference: true,
      recursive: true,
    });
  }
  return Result.ok(paths.length);
}

/** Writes the files of the repository's alpha on the remote, as last fetched, and touches nothing of the repository. */
export async function copyPublished(
  source: string,
  seed: string,
): Promise<Result<number, ContextInputUnreadable>> {
  const archive = `${seed}.tar`;
  const store = await capture(
    ["jj", "--ignore-working-copy", "git", "root"],
    source,
  );
  if (store.isErr()) return Result.err(store.error);
  await mkdir(seed, { recursive: true });
  for (const argv of [
    [
      "git",
      "--git-dir",
      store.value.trim(),
      "archive",
      "-o",
      archive,
      "refs/remotes/origin/alpha",
    ],
    ["tar", "-xf", archive, "-C", seed],
  ]) {
    const done = await capture(argv, source);
    if (done.isErr()) return Result.err(done.error);
  }
  const listed = await capture(["tar", "-tf", archive], source);
  await rm(archive, { force: true });
  if (listed.isErr()) return Result.err(listed.error);
  const files = listed.value.split("\n").filter((name) => /[^/]$/u.test(name));
  return Result.ok(files.length);
}

/** Turns the copied files into a repository to clone from, with alpha as its branch, and writes the block beside it. */
async function seedOf(
  context: string,
  task: string,
): Promise<Result<string[], ContextInputUnreadable>> {
  const seed = join(context, "dotfiles");
  const readme = Bun.file(join(seed, "README.md"));
  const start = startOf((await readme.exists()) ? await readme.text() : "");
  if (start === undefined)
    return Result.err(
      new ContextInputUnreadable({
        message:
          "README.md does not begin with a block that fetches a repository",
      }),
    );
  for (const argv of [
    ["git", "init", "-q", "-b", "alpha", seed],
    ["git", "-C", seed, "add", "-A", "-f"],
    [
      "git",
      "-C",
      seed,
      "-c",
      "user.name=fresh",
      "-c",
      "user.email=fresh@example.invalid",
      "commit",
      "-q",
      "-m",
      "seed",
    ],
    [
      "git",
      "clone",
      "-q",
      "--bare",
      "--no-local",
      seed,
      join(context, "origin.git"),
    ],
  ]) {
    const made = await capture(argv, context);
    if (made.isErr()) return Result.err(made.error);
  }
  await rm(seed, { recursive: true, force: true });
  await Bun.write(join(context, "start.sh"), `${start.block}\n`);
  return Result.ok([
    "--build-arg",
    `URL=${start.url}`,
    "--build-arg",
    `NAME=${start.name}`,
    "--build-arg",
    `TASK=${task}`,
  ]);
}

async function main(): Promise<number> {
  const { repo, task } = parseArgs({
    options: {
      repo: { type: "string" },
      task: { type: "string", default: "check" },
    },
  }).values;
  const source = resolve(repo ?? REPO_ROOT);
  const recipe = repo === undefined ? "Dockerfile" : "repository.Dockerfile";
  // wslc.exe is WSL's own container CLI; it takes a Windows path for the build context.
  const runner = ["docker", "podman", "wslc.exe"].find(
    (name) => Bun.which(name) !== null,
  );
  if (runner === undefined) {
    say("no container runner on PATH (docker, podman or wslc.exe)");
    return 2;
  }
  if (runner === "wslc.exe") {
    const free = await windowsFreeMb();
    if (free === undefined || free < WINDOWS_FREE_MB_MIN) {
      say(
        `Windows has ${free ?? "an unknown number of"} MB of free memory and the build needs ${WINDOWS_FREE_MB_MIN}: run it later`,
      );
      return 2;
    }
    const limited = await limitWslc();
    if (limited.isErr()) {
      say(limited.error.message);
      return 2;
    }
  }
  const context = await mkdtemp(join(tmpdir(), "dotfiles-fresh-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(context, { recursive: true, force: true }),
  };
  const seed = join(context, "dotfiles");
  const copied = await (repo === undefined
    ? copyTracked(source, seed)
    : copyPublished(source, seed));
  if (copied.isErr()) {
    say(copied.error.message);
    return 2;
  }
  await cp(
    join(REPO_ROOT, "tools/repo/fresh-machine", recipe),
    join(context, "Dockerfile"),
  );
  const args = repo === undefined ? Result.ok([]) : await seedOf(context, task);
  if (args.isErr()) {
    say(args.error.message);
    return 2;
  }
  let where = context;
  if (runner === "wslc.exe") {
    const windows = await capture(["wslpath", "-w", context], REPO_ROOT);
    if (windows.isErr()) {
      say(windows.error.message);
      return 2;
    }
    where = windows.value.trim();
  }
  say(`${runner} build: ${copied.value} files of ${source}, ${recipe}`);
  const build = Bun.spawn(
    [
      runner,
      "build",
      "--progress",
      "plain",
      "-t",
      "dotfiles-fresh",
      ...args.value,
      where,
    ],
    {
      cwd: REPO_ROOT,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      timeout: 3_600_000,
    },
  );
  const code = await build.exited;
  if (runner === "wslc.exe") await endWslc();
  say(code === 0 ? "PASS — the bootstrap completed" : `FAIL — exit ${code}`);
  return code === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
