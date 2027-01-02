// What a deletion must never take: a workspace jj still lists, the default one, a repository's store, and a file whose
// attributes cannot be read. Real jj repositories; agx is a stand-in whose answer each case gives.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { directoryProtection, removeTree } from "#src/lib/remove-tree.ts";
import { protectedReason } from "#src/lib/protected.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function jj(cwd: string, ...args: string[]): void {
  const said = Bun.spawnSync(["jj", ...args], { cwd, env: process.env });
  expect(said.exitCode, said.stderr.toString()).toBe(0);
}

/** A repository with one workspace beside it; `runs` is what agx says of the workers in it. */
async function world(runs: (workspace: string) => string) {
  const root = tempRoot("repo-guard-");
  const repo = join(root, "repo");
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  jj(repo, "git", "init");
  jj(repo, "workspace", "add", "--name", "side", workspace);
  writeFileSync(join(workspace, "work"), "not landed");
  await standIn(
    join(bin, "agx"),
    `#!${process.execPath}\n${runs(workspace)}\n`,
  );
  const path = process.env["PATH"];
  process.env["PATH"] = `${bin}:${path}`;
  cleanups.push(() => {
    process.env["PATH"] = path;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, workspace };
}
const NO_RUNS = () => 'process.stdout.write("[]");';
// No process holds anything open, so that each refusal below comes from the guard it is about.
const procDir = tempRoot("repo-guard-proc-");
const remove = (path: string, immutable: () => boolean | null = () => false) =>
  removeTree(path, {
    uid: process.getuid?.() ?? 0,
    protection: { procDir },
    immutable,
    progress: false,
  });

test("a workspace jj still lists is kept, and the refusal says how to give it up", async () => {
  const { workspace } = await world(NO_RUNS);
  const result = await remove(workspace);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result.refused)).toContain("jj workspace forget first");
  expect(existsSync(join(workspace, "work"))).toBe(true);
});

test("the workspace that holds the repository is kept", async () => {
  const { repo } = await world(NO_RUNS);
  expect(await directoryProtection(repo)).toBe("repo store holder");
  expect(JSON.stringify((await remove(repo)).refused)).toContain(
    "repo store holder",
  );
  expect(existsSync(join(repo, ".jj/repo/store"))).toBe(true);
});

test("a repository anywhere below keeps the whole tree, its siblings too", async () => {
  const { root } = await world(NO_RUNS);
  const tree = join(root, "tree");
  mkdirSync(join(tree, "nested/.git"), { recursive: true });
  writeFileSync(join(tree, "sibling"), "x");
  const result = await remove(tree);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result.refused)).toContain("repo store holder");
  expect(existsSync(join(tree, "sibling"))).toBe(true);
});

test("a workspace jj forgot is kept while a run in it is not judged, and goes when none is", async () => {
  const unjudged = await world(
    (workspace) =>
      `process.stdout.write(${JSON.stringify(JSON.stringify([{ id: "r1", workspace, state: "ended", judgment: null }]))});`,
  );
  jj(unjudged.repo, "workspace", "forget", "side");
  expect(await directoryProtection(unjudged.workspace)).toContain("unjudged");
  expect(JSON.stringify((await remove(unjudged.workspace)).refused)).toContain(
    "unjudged",
  );
  expect(existsSync(join(unjudged.workspace, "work"))).toBe(true);

  const free = await world(NO_RUNS);
  jj(free.repo, "workspace", "forget", "side");
  expect((await remove(free.workspace)).ok).toBe(true);
  expect(existsSync(free.workspace)).toBe(false);
});

test.each([
  ["fails", "process.exitCode = 1;"],
  ["answers with something else", 'process.stdout.write("not-json");'],
])("a workspace is kept when agx %s", async (_, body) => {
  const { repo, workspace } = await world(() => body);
  jj(repo, "workspace", "forget", "side");
  expect(await directoryProtection(workspace)).toContain("run inventory");
  expect(JSON.stringify((await remove(workspace)).refused)).toContain(
    "run inventory",
  );
  expect(existsSync(join(workspace, "work"))).toBe(true);
});

test("what may be immutable is kept, with the command that settles it", async () => {
  const { root } = await world(NO_RUNS);
  const tree = join(root, "unknown");
  mkdirSync(tree);
  writeFileSync(join(tree, "data"), "keep");
  const result = await remove(tree, () => null);
  expect(result.refused[0]).toMatchObject({
    path: tree,
    reason: "immutable or append-only status is unknown",
  });
  expect(result.refused[0]?.repair).toContain("chattr");
  expect(existsSync(join(tree, "data"))).toBe(true);
});

test.each([
  ["repo/.venv", "project environment or dependencies belong to repo"],
  ["repo/node_modules", "project environment or dependencies belong to repo"],
  [
    "repo/node_modules/package",
    "project environment or dependencies belong to repo",
  ],
  // The programs of ~/.bun/bin lead here, though no repository owns the folder.
  [".bun/install/global/node_modules", "tool installation root"],
])("%s is kept: %s", async (path, reason) => {
  const home = tempRoot("repo-guard-home-");
  cleanups.push(() => {
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(home, path), { recursive: true });
  expect(
    await protectedReason(join(home, path), {
      home,
      procDir,
      repoRoots: [join(home, "repo")],
      protectedPaths: [],
      ignoreUnreadableProcs: [],
      brewPrefix: null,
    }),
  ).toBe(reason);
});
