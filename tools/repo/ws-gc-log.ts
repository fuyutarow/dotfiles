import { cli } from "cleye";
import { mkdir, open, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { exists } from "@dotfiles/shared/src/files.ts";
import { run } from "@dotfiles/shared/src/program.ts";

// The repositories whose finished workspaces are put away unattended, home-relative. Named, never "all": a run removes folders, so
// a repository is added when its owner agrees. coralbase is left out: its removals need approval. What else each asked for follows it.
const REPOSITORIES: Record<string, readonly string[]> = {
  dotfiles: [],
  "Workspace/firedancer": [],
  // Its coordinators read a result before its workspace goes.
  "Workspace/research-record-v3": ["--judged-only"],
  "Workspace/retrospectives": [],
  "Workspace/soks": [],
  "Workspace/standard-skills": [],
};

// agx ws store puts every file into the workspace's commit, compares, and only then removes the folder. Before 11.12.1 it could take
// the version of a change without the worker's results; from 11.13.0 it also sees workspaces that no run used, and records whose
// folder is gone (tried on five repositories, every file compared, 2026-12-25). 11.13.0 also takes folders outside <repo>.ws, which
// a person or another program put there.
const AGX_MINIMUM = "11.13.1";

const directory = join(
  process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local/state"),
  "ws-gc",
);
const pattern =
  /^ws-gc-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f-]+\.log$/u;

async function rotate(): Promise<boolean> {
  const files = (await readdir(directory))
    .filter((name) => pattern.test(name))
    .toSorted()
    .toReversed();
  for (const name of files.slice(48)) {
    const old = join(directory, name);
    const rip = Bun.which("rip");
    if (rip === null) {
      await unlink(old);
      continue;
    }
    const result = Bun.spawn([rip, old], {
      stdout: "ignore",
      stderr: "inherit",
      timeout: 30_000,
    });
    if ((await result.exited) !== 0) {
      process.stderr.write(`ws-gc-log: rip failed for ${old}\n`);
      return false;
    }
  }
  return true;
}

async function main() {
  // It deletes: --help must only tell, and a word nobody declared must not start it.
  const given = cli(
    {
      name: "ws-gc-log",
      strictFlags: true,
      parameters: [],
      help: {
        description: `Stores the finished workspaces of ${Object.keys(REPOSITORIES).join(", ")} in their history at once, removes their folders, and logs it. Runs nightly (ws-gc.timer). To look without changing: agx ws store`,
      },
    },
    undefined,
    process.argv.slice(2),
  );
  if (given._.length > 0) {
    process.stderr.write(
      `ws-gc-log: takes no argument (got ${given._.join(" ")}); nothing was collected\n`,
    );
    return 2;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const timestamp = Temporal.Now.instant()
    .toString({ smallestUnit: "millisecond" })
    .replaceAll(":", "-");
  const path = join(directory, `ws-gc-${timestamp}-${crypto.randomUUID()}.log`);
  await using file = await open(path, "wx", 0o600);
  if (!(await rotate())) return 1;
  let pending = Promise.resolve();
  const relay = async (
    stream: ReadableStream<Uint8Array>,
    target: NodeJS.WriteStream,
  ) => {
    for await (const chunk of stream) {
      pending = pending.then(() => file.writeFile(chunk));
      await pending;
      target.write(chunk);
    }
  };
  const agx = [
    "mise",
    "-C",
    join(homedir(), "dotfiles"),
    "exec",
    "--",
    "agx",
  ] as const;
  const told = await run([...agx, "-V"], { timeoutMs: 30_000 });
  const version = told.isOk()
    ? (told.value.stdout.match(/\d+\.\d+\.\d+/u)?.[0] ?? "0.0.0")
    : "0.0.0";
  if (Bun.semver.order(version, AGX_MINIMUM) < 0) {
    const why = told.isErr()
      ? told.error.message
      : `agx ${version} is older than ${AGX_MINIMUM} (brew upgrade fuyutarow/tap/agx)`;
    const refusal = `ws-gc-log: ${why}; nothing was collected\n`;
    await file.writeFile(refusal);
    process.stderr.write(refusal);
    return 1;
  }
  let worst = 0;
  for (const [name, asked] of Object.entries(REPOSITORIES)) {
    const repository = join(homedir(), name);
    if (!(await exists(repository))) continue;
    // bounded: systemd's TimeoutStartSec controls the whole service process group.
    const child = Bun.spawn(
      [
        ...agx,
        "ws",
        "store",
        "--repo",
        repository,
        "--json",
        "--budget-seconds",
        "600",
        "--apply",
        ...asked,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [, , code] = await Promise.all([
      relay(child.stdout, process.stdout),
      relay(child.stderr, process.stderr),
      child.exited,
    ]);
    // One repository that fails does not keep the next from its turn.
    worst = Math.max(worst, code);
    // Unreferenced objects only, at jj's default age: operations are never abandoned, so undo history stays.
    const collected = await run(["jj", "-R", repository, "util", "gc"], {
      timeoutMs: 300_000,
    });
    if (collected.isErr()) {
      const failure = `ws-gc-log: jj util gc in ${repository}: ${collected.error.message}\n`;
      await file.writeFile(failure);
      process.stderr.write(failure);
      worst = Math.max(worst, 1);
    }
  }
  return worst;
}

process.exitCode = await Promise.try(main).then(
  (code) => code,
  (error: unknown) => {
    process.stderr.write(`ws-gc-log: ${String(error)}\n`);
    return 1;
  },
);
