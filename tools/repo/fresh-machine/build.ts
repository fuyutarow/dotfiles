// `mise run test:fresh` — does an empty Linux machine become a working one through
// tools/repo/bootstrap-linux.sh? Builds tools/repo/fresh-machine/Dockerfile from the files jj tracks in
// this checkout (uncommitted edits included), so an init change is tried before it is pushed.
//
// Not part of `test`: the build installs the core packages from nothing and takes many
// minutes. Run it when the init path changes. A container cannot show systemd user units, /etc
// links, the login shell or WSL's services; a pass here does not cover those.
// Exit: 0 the image built · 1 the bootstrap failed (its output says where) · 2 no runner, too little memory, or usage.
import { ending } from "@dotfiles/shared/src/program.ts";
import { exists } from "@dotfiles/shared/src/files.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

/** What the virtual machine of wslc took during a build on 2026-12-26 was 13.5 GB, beside what WSL holds. */
const WINDOWS_FREE_MB_MIN = 16_384;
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

/** Give Windows its memory and disk back: the machine of wslc stays, with the image in it, until someone ends it. */
async function endWslc(): Promise<void> {
  for (const argv of [
    ["wslc.exe", "rmi", "dotfiles-fresh"],
    ["wslc.exe", "system", "session", "terminate"],
  ])
    await ending(argv, { cwd: REPO_ROOT, timeoutMs: 60_000 });
}

async function main(): Promise<number> {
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
  }
  const tracked = await capture(
    ["jj", "file", "list", "-T", 'path ++ "\\0"'],
    REPO_ROOT,
  );
  if (tracked.isErr()) {
    say(tracked.error.message);
    return 2;
  }
  const context = await mkdtemp(join(tmpdir(), "dotfiles-fresh-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(context, { recursive: true, force: true }),
  };
  const paths = tracked.value.split("\0").filter(Boolean);
  for (const path of paths) {
    const target = join(context, "dotfiles", path);
    await mkdir(dirname(target), { recursive: true });
    // A tracked path deleted in the working copy is simply absent from the seed.
    if (!(await exists(join(REPO_ROOT, path)))) continue;
    // Tracked symlinks are copied as their targets: wslc sends the context through a Windows share
    // that cannot read a link ("readlink …: function not implemented").
    await cp(join(REPO_ROOT, path), target, {
      dereference: true,
      recursive: true,
    });
  }
  await cp(
    join(REPO_ROOT, "tools/repo/fresh-machine/Dockerfile"),
    join(context, "Dockerfile"),
  );
  let where = context;
  if (runner === "wslc.exe") {
    const windows = await capture(["wslpath", "-w", context], REPO_ROOT);
    if (windows.isErr()) {
      say(windows.error.message);
      return 2;
    }
    where = windows.value.trim();
  }
  say(
    `${runner} build: ${paths.length} tracked files, tools/repo/fresh-machine/Dockerfile`,
  );
  const build = Bun.spawn([runner, "build", "-t", "dotfiles-fresh", where], {
    cwd: REPO_ROOT,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    timeout: 3_600_000,
  });
  const code = await build.exited;
  if (runner === "wslc.exe") await endWslc();
  say(code === 0 ? "PASS — the bootstrap completed" : `FAIL — exit ${code}`);
  return code === 0 ? 0 : 1;
}

process.exitCode = await main();
