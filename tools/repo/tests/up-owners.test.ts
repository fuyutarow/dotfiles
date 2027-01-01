// Each thing that `mise run up` raises has one owner, and a step says only what happened.
import { miseTasks } from "@dotfiles/shared/src/mise-tasks.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const boxes: string[] = [];
afterEach(async () => {
  await Promise.all(
    boxes.splice(0).map((box) => rm(box, { recursive: true, force: true })),
  );
});

/** A temporary HOME and PATH; every stub appends its command line to `calls`. */
async function machine() {
  const home = await mkdtemp(join(tmpdir(), "up-owners-"));
  boxes.push(home);
  const bin = join(home, "bin");
  const calls = join(home, "calls");
  await mkdir(bin);
  await writeFile(calls, "");
  const stub = async (path: string, body = ""): Promise<void> => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    await writeFile(
      path,
      `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`,
    );
    await chmod(path, 0o755);
  };
  const run = async (argv: string[]) => {
    const child = Bun.spawn(argv, {
      env: { HOME: home, PATH: bin },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, err, code, calls: await Bun.file(calls).text() };
  };
  return { home, bin, stub, run };
}

test.each([
  {
    system: "Darwin",
    calls: "uname -s\n",
    out: "agy: Homebrew raises it on macOS (up:packages)\n",
  },
  { system: "Linux", calls: "uname -s\nagy update\n", out: "" },
])("up:antigravity on $system", async ({ system, calls, out }) => {
  const tasks = (await miseTasks(REPO_ROOT)).unwrap();
  const script = z.string().safeParse(tasks["up:antigravity"]?.run);
  const box = await machine();
  await box.stub(join(box.bin, "uname"), `echo ${system}`);
  await box.stub(join(box.bin, "agy"));
  const got = await box.run(["/bin/sh", "-c", script.data ?? "exit 127"]);
  expect(got).toStrictEqual({ out, err: "", code: 0, calls });
});

/** A machine on which `uv tool upgrade` moves ccc from 1.0.0 to 2.0.0. */
async function upgrading(options: { unit: boolean; restartExit: number }) {
  const box = await machine();
  const upgraded = join(box.home, "upgraded");
  await box.stub(
    join(box.bin, "uv"),
    `if [ "$2" = upgrade ]; then : > '${upgraded}'
elif [ -e '${upgraded}' ]; then echo 'cocoindex-code v2.0.0'
else echo 'cocoindex-code v1.0.0'; fi`,
  );
  const restart = `exit ${options.restartExit}`;
  await box.stub(
    join(box.bin, "ccc"),
    `if [ "$2" = restart ]; then ${restart}; fi`,
  );
  await box.stub(join(box.bin, "systemctl"), restart);
  const python = join(
    box.home,
    ".local/share/uv/tools/cocoindex-code/bin/python",
  );
  await mkdir(dirname(python), { recursive: true });
  await box.stub(python);
  if (options.unit) {
    const units = join(box.home, ".config/systemd/user");
    await mkdir(units, { recursive: true });
    await writeFile(join(units, "ccc-daemon.service"), "");
  }
  return box.run([
    process.execPath,
    join(REPO_ROOT, "config/cocoindex/upgrade.ts"),
  ]);
}

test.each([
  {
    unit: true,
    used: "systemctl --user restart ccc-daemon",
    unused: "ccc daemon restart",
  },
  { unit: false, used: "ccc daemon restart", unused: "systemctl" },
])(
  "up:ccc restarts by `$used` and tells a failure",
  async ({ unit, used, unused }) => {
    const ok = await upgrading({ unit, restartExit: 0 });
    expect(ok.calls).toContain(used);
    expect(ok.calls).not.toContain(unused);
    expect(ok.out).toContain("daemon restarted");
    expect(ok.code).toBe(0);

    const failed = await upgrading({ unit, restartExit: 3 });
    expect(failed.calls).toContain(used);
    expect(failed.out).not.toContain("daemon restarted");
    expect(failed.err).toContain("daemon not restarted");
    expect(failed.code).toBe(1);
  },
);
