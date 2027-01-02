import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

test("an existing updated executable is preserved and passes check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reason-network-test-"));
  const binary = join(dir, "reason-network");
  const content = "#!/bin/sh\necho updated-version\n";
  await using cleanup = {
    [Symbol.asyncDispose]: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
  void cleanup;
  await writeFile(binary, content);
  // executable-ok: the case asserts that install leaves this file's own bytes unchanged
  await chmod(binary, 0o755);
  for (const action of ["install", "install", "check"]) {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "install.ts"), action],
      {
        env: { ...process.env, PATH: dir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await child.exited).toBe(0);
    expect(await readFile(binary, "utf8")).toBe(content);
  }
});

test.skipIf(process.platform === "linux" && process.arch === "x64")(
  "on a platform without a build, install is a told skip and check fails",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "reason-network-skip-"));
    await using cleanup = {
      [Symbol.asyncDispose]: async () => {
        await rm(dir, { recursive: true, force: true });
      },
    };
    void cleanup;
    const run = (action: string) =>
      Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "install.ts"), action],
        { env: { ...process.env, PATH: dir } },
      );
    const install = run("install");
    expect(install.exitCode).toBe(0);
    expect(install.stdout.toString()).toContain("nothing was done");
    expect(run("check").exitCode).toBe(1);
  },
);

async function upgradeWith(path: string) {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "install.ts"), "upgrade"],
    { env: { ...process.env, PATH: path }, stdout: "pipe", stderr: "pipe" },
  );
  return { code: await child.exited, out: await child.stdout.text() };
}

test("upgrade runs the installed binary's own upgrade, and skips where none is installed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reason-network-upgrade-"));
  await using cleanup = {
    [Symbol.asyncDispose]: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
  void cleanup;
  const run = upgradeWith;
  const absent = await run(join(dir, "empty"));
  expect(absent.code).toBe(0);
  expect(absent.out).toContain("nothing to upgrade");
  const binary = join(dir, "reason-network");
  const calls = join(dir, "calls");
  await standIn(binary, `#!/bin/sh\necho "$@" >> ${calls}\n`);
  expect((await run(dir)).code).toBe(0);
  expect(await readFile(calls, "utf8")).toBe("upgrade\n");
  await standIn(binary, `#!/bin/sh\nexit 3\n`);
  expect((await run(dir)).code).toBe(1);
});
