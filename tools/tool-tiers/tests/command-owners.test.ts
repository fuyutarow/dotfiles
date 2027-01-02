import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findCommandOwners, groupCommands } from "#src/tool-tiers.ts";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const put = async (folder: string, name: string) => {
  await mkdir(folder, { recursive: true });
  await Bun.write(join(folder, name), "#!/bin/sh\n");
  // executable-ok: the check judges real files and the links between them; nothing launches it
  await chmod(join(folder, name), 0o755);
  return join(folder, name);
};
const link = async (target: string, path: string) => {
  await mkdir(dirname(path), { recursive: true });
  await symlink(target, path);
};

/** A HOME with a Homebrew prefix in it, and a system folder outside it. */
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "command-owners-")));
  roots.push(root);
  const home = join(root, "home");
  const brew = join(home, "brew/bin");
  const local = join(home, ".local/bin");
  const system = join(root, "usr/bin");
  const find = (folders: string[], declared: string[] = []) =>
    findCommandOwners({
      path: folders.join(":"),
      home,
      brewPrefix: join(home, "brew"),
      declared,
    });
  return { home, brew, local, system, put, link, find };
}

test("grouping counts real files, not the folders that offer them", () => {
  const groups = groupCommands([
    { name: "a", folder: "/one", real: "/x" },
    { name: "a", folder: "/two", real: "/x" },
    { name: "b", folder: "/one", real: "/y" },
    { name: "b", folder: "/two", real: "/z" },
  ]);
  expect([...(groups.get("a") ?? [])]).toStrictEqual([["/x", "/one"]]);
  expect(groups.get("b")?.size).toBe(2);
});

test("two files of one name are a conflict that names each and the one that runs", async () => {
  const f = await fixture();
  const first = await f.put(f.local, "pdfinfo");
  const second = await f.put(f.brew, "pdfinfo");
  await f.put(f.brew, "single");
  expect((await f.find([f.local, f.brew])).conflicts).toStrictEqual([
    { command: "pdfinfo", files: [first, second], runs: first },
  ]);
  const system = await f.put(f.system, "pdfinfo");
  const [conflict] = (await f.find([f.system, f.local, f.brew])).conflicts;
  expect(conflict?.runs).toBe(system);
});

test("links to one file, mise's folders, system folders and rustup proxies are no second owner", async () => {
  const f = await fixture();
  const bun = await f.put(f.brew, "bun");
  await f.link(bun, join(f.local, "bun"));
  await f.put(f.system, "bun");
  const shims = join(f.home, ".local/share/mise/shims");
  await f.put(shims, "bun");
  const cargo = join(f.home, ".cargo/bin");
  const rustup = await f.put(cargo, "rustup");
  await f.link(rustup, join(cargo, "rustc"));
  await f.put(f.brew, "rustc");
  const found = await f.find(
    [f.brew, f.local, shims, cargo, f.system],
    ["bun"],
  );
  expect(found).toStrictEqual({ conflicts: [], unreadable: [] });
});

test("a declared Homebrew command replaced by a system file is told; one replaced by mise is not", async () => {
  const f = await fixture();
  const brew = await f.put(f.brew, "git");
  const system = await f.put(f.system, "git");
  const shims = join(f.home, ".local/share/mise/shims");
  await f.put(shims, "git");
  expect((await f.find([f.system, f.brew], ["git"])).conflicts).toStrictEqual([
    { command: "git", files: [system, brew], runs: system },
  ]);
  expect((await f.find([shims, f.brew], ["git"])).conflicts).toStrictEqual([]);
  expect((await f.find([f.brew, f.system], ["git"])).conflicts).toStrictEqual(
    [],
  );
});

test("a folder that cannot be read is reported, an absent one is not", async () => {
  const f = await fixture();
  await f.put(f.local, "x");
  await chmod(f.local, 0o000);
  const found = await f.find([f.local, join(f.home, "gone")]);
  // executable-ok: restores a folder that the case made unreadable
  await chmod(f.local, 0o755);
  expect(found.unreadable).toStrictEqual([f.local]);
});

test("doctor reads the login shell PATH and fails naming both files", async () => {
  const f = await fixture();
  const brew = await f.put(f.brew, "twice");
  await standIn(join(f.brew, "brew"), "#!/bin/sh\nexit 0\n");
  const local = await f.put(f.local, "twice");
  await Bun.write(
    join(f.home, ".zprofile"),
    `export PATH='${f.brew}:${f.local}:/usr/bin:/bin'\n`,
  );
  const child = Bun.spawn(
    [process.execPath, join(REPO_ROOT, "tools/repo/doctor.ts")],
    {
      env: {
        ...process.env,
        HOME: f.home,
        ZDOTDIR: f.home,
        DOTFILES: REPO_ROOT,
        DOCTOR_ONLY: "command-owners",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  const [out, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  expect(code, out).toBe(1);
  expect(out).toContain(`twice: ${brew}, ${local} (runs: ${brew})`);
});
