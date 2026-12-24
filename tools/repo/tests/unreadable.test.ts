// What cannot be read is not what is not there: each decision that once took the two for the same.
// A link to itself (ELOOP) and a folder where a file is meant (EISDIR) are unreadable for any user.
import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deployCccDaemon } from "@dotfiles/cocoindex/deploy-daemon.ts";
import { googleDriveTargets } from "#root/link-dots.ts";
import { packageBinProblems } from "#root/lint-package-bins.ts";
import { checkBunFloor, checkDeps, checkMcp, type Ctx } from "#root/doctor.ts";
import { checkCodexHookTrust } from "#root/doctor/codex-hook-trust.ts";
import { leakedBy, lintStatic } from "#root/lint-tmp-leaks.ts";
import {
  resolvesIntoRepository,
  skillFiles,
} from "#root/skills-declaration.ts";
import { targetSkillNames } from "#root/skills-install.ts";
import { refusal } from "#root/tests/refusal.ts";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "unreadable-"));
}

async function loop(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await symlink(path, path);
}

const context = (root: string): Ctx => ({
  home: root,
  dotfiles: root,
  isMac: false,
  isWsl: false,
  isCoreBox: true,
});

test("installed skill names that cannot be listed stop the removal, an absent folder does not", async () => {
  const home = await scratch();
  expect((await targetSkillNames(home)).isOk()).toBe(true);
  await loop(join(home, ".agents/skills"));
  expect((await targetSkillNames(home)).isErr()).toBe(true);
  await rm(home, { recursive: true, force: true });
});

test("a path that cannot be followed is not written through", async () => {
  const root = await scratch();
  expect(await resolvesIntoRepository("/nonexistent-path", root)).toBe(false);
  await loop(join(root, "self"));
  expect(await resolvesIntoRepository(join(root, "self"), "/nonexistent")).toBe(
    true,
  );
  await rm(root, { recursive: true, force: true });
});

test("a SKILL.md that cannot be read fails the listing", async () => {
  const root = await scratch();
  await mkdir(join(root, "one"), { recursive: true });
  expect((await skillFiles(root)).unwrap()).toStrictEqual([]);
  await mkdir(join(root, "one/SKILL.md"));
  expect((await skillFiles(root)).isErr()).toBe(true);
  await rm(root, { recursive: true, force: true });
});

test("doctor does not skip or pass over what it cannot read", async () => {
  const root = await scratch();
  await mkdir(join(root, "package.json"), { recursive: true });
  expect((await checkDeps(context(root))).verdict).toBe("WARN");
  await mkdir(join(root, ".codex/hooks.json"), { recursive: true });
  expect((await checkCodexHookTrust(context(root))).verdict).toBe("FAIL");
  await rm(join(root, "package.json"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ engines: { bun: ">=1.0.0" } }),
  );
  await loop(join(root, ".local/state/mise/tracked-configs"));
  const floor = await checkBunFloor(context(root), join(root, "brew"), "");
  expect(floor.verdict).toBe("FAIL");
  await rm(root, { recursive: true, force: true });
});

test("a temporary folder that cannot be listed does not pass the leak check", async () => {
  const root = await scratch();
  await loop(join(root, "tmp"));
  expect(await leakedBy(join(root, "tmp"), async () => {})).not.toStrictEqual(
    [],
  );
  await rm(root, { recursive: true, force: true });
});

test("a unit that cannot be inspected is not overwritten", async () => {
  const root = await scratch();
  const units = join(root, ".config/systemd/user");
  await mkdir(join(root, "config/cocoindex"), { recursive: true });
  await writeFile(
    join(root, "config/cocoindex/ccc-daemon.service.wsl"),
    "[Unit]\n",
  );
  await loop(units);
  const failure = refusal(
    await deployCccDaemon(
      { home: root, dotfiles: root, os: "linux", mode: "apply" },
      () => Promise.resolve({ code: 0, out: "" }),
      true,
    ),
  );
  expect(failure?.message).toContain("cannot inspect");
  expect(await readlink(units)).toBe(units);
  await rm(root, { recursive: true, force: true });
});

test("files without read permission are findings, not empty files", async () => {
  const root = await scratch();
  const source = join(root, "tools/repo/a.test.ts");
  const manifest = join(root, "package.json");
  const servers = join(root, ".mcp.json");
  await mkdir(join(root, "tools/repo"), { recursive: true });
  for (const path of [source, manifest, servers]) {
    await writeFile(path, "{}");
    await chmod(path, 0);
  }
  expect((await lintStatic(root)).join("\n")).toContain("cannot be scanned");
  expect((await packageBinProblems(root)).join("\n")).toContain("package.json");
  expect((await checkMcp(context(root))).verdict).toBe("WARN");
  await rm(root, { recursive: true, force: true });
});

test("a Drive walk that could not search a folder is not remembered as finding nothing", async () => {
  const root = await scratch();
  const closed = join(root, "drive/My Drive/closed");
  const cachePath = join(root, "cache.json");
  await mkdir(closed, { recursive: true });
  await chmod(closed, 0);
  await googleDriveTargets(root, "wsl", {
    wslRoot: join(root, "drive"),
    cachePath,
  });
  expect(await Bun.file(cachePath).exists()).toBe(false);
  await chmod(closed, 0o700);
  await rm(root, { recursive: true, force: true });
});
