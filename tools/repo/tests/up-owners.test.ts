// Each thing that `mise run up` raises has one owner, and a step says only what happened.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { raiseAgy } from "#root/agy-update.ts";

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
  ["darwin", ""],
  ["linux", "agy update\n"],
])("on %s agy is raised by its owner", async (platform, calls) => {
  const box = await machine();
  await box.stub(join(box.bin, "agy"));
  const env = { HOME: box.home, PATH: box.bin };
  expect(await raiseAgy(platform, env)).toBe(0);
  expect(await Bun.file(join(box.home, "calls")).text()).toBe(calls);
});

/** A machine whose `uv` replaces ~/.local/bin/ccc by its own link whenever it writes the tool. */
async function upgrading(options: {
  unit?: boolean;
  restartExit?: number;
  after?: string;
  upgradeExit?: number;
  verifyExit?: number;
  script?: boolean;
}) {
  const box = await machine();
  const upgraded = join(box.home, "upgraded");
  const tool = join(box.home, ".local/share/uv/tools/cocoindex-code/bin");
  const script = join(tool, "ccc");
  const entry = join(box.home, ".local/bin/ccc");
  await mkdir(tool, { recursive: true });
  await mkdir(dirname(entry), { recursive: true });
  if (options.script !== false)
    await writeFile(script, "#!/bin/sh\n# uv's script\n");
  const relink = `/bin/ln -sf '${script}' '${entry}'`;
  await box.stub(
    join(box.bin, "uv"),
    `if [ "$2" = upgrade ]; then : > '${upgraded}'; ${relink}; exit ${options.upgradeExit ?? 0}
elif [ "$2" = install ]; then ${relink}
elif [ -e '${upgraded}' ]; then echo 'cocoindex-code v${options.after ?? "2.0.0"}'
else echo 'cocoindex-code v1.0.0'; fi`,
  );
  const restart = `exit ${options.restartExit ?? 0}`;
  // The daemon is restarted only once the owned entry is back.
  await box.stub(
    join(box.bin, "ccc"),
    `if [ "$2" = restart ]; then [ -L '${entry}' ] && exit 9; ${restart}; fi`,
  );
  await box.stub(join(box.bin, "systemctl"), restart);
  await box.stub(join(tool, "python"), `exit ${options.verifyExit ?? 0}`);
  if (options.unit === true) {
    const units = join(box.home, ".config/systemd/user");
    await mkdir(units, { recursive: true });
    await writeFile(join(units, "ccc-daemon.service"), "");
  }
  const ran = await box.run([
    process.execPath,
    join(REPO_ROOT, "config/cocoindex/upgrade.ts"),
  ]);
  return { ...ran, entry, script };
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

test.each([
  { state: "same version", options: { after: "1.0.0" }, code: 0 },
  { state: "new version", options: {}, code: 0 },
  { state: "failed upgrade", options: { upgradeExit: 2 }, code: 1 },
  { state: "rollback", options: { verifyExit: 1 }, code: 1 },
])(
  "up:ccc puts the owned entry back: $state",
  async ({ state, options, code }) => {
    const ran = await upgrading(options);
    expect(ran.code, ran.err).toBe(code);
    expect(ran.calls.includes("uv tool install --force")).toBe(
      state === "rollback",
    );
    expect((await lstat(ran.entry)).isSymbolicLink()).toBe(false);
    expect(await readFile(ran.entry, "utf8")).toBe(
      await readFile(join(REPO_ROOT, "config/cocoindex/ccc-entry"), "utf8"),
    );
    expect(await realpath(join(dirname(ran.entry), "ccc-backend"))).toBe(
      await realpath(ran.script),
    );
  },
);

test("up:ccc tells that the entry could not be put back", async () => {
  const ran = await upgrading({ after: "1.0.0", script: false });
  expect(ran.err).toContain("owned entry not put back");
  expect(ran.code).toBe(1);
});
