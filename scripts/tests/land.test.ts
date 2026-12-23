import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { land } from "#root/land.ts";

// Each case builds real jj repositories.
setDefaultTimeout(60_000);

const scratch = await mkdtemp(join(tmpdir(), "land-test-"));
const path = process.env["PATH"];
beforeAll(async () => {
  // Stands in for `mise run commit -- -m <message> --push -- <path>...`: the checks refuse a file that says "bad".
  const bin = join(scratch, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "mise"),
    `#!${process.execPath}
import { $ } from "bun";
const [, , , , message, , , ...paths] = process.argv.slice(2);
for (const path of paths)
  if ((await Bun.file(path).exists()) && (await Bun.file(path).text()).includes("bad")) process.exit(1);
await $\`jj commit -m \${message} -- \${paths.map((path) => "root-file:" + JSON.stringify(path))}\`.quiet();
await $\`jj bookmark set alpha -r @-\`.quiet();
`,
  );
  await chmod(join(bin, "mise"), 0o755);
  process.env["PATH"] = `${bin}:${path}`;
});
afterAll(async () => {
  process.env["PATH"] = path;
  await rm(scratch, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(scratch, "repo-"));
  await $`jj git init --colocate`.cwd(root).quiet();
  await writeFile(join(root, "a.txt"), "a\n");
  await writeFile(join(root, "b.txt"), "b\n");
  await $`jj commit -m base`.cwd(root).quiet();
  await $`jj bookmark create alpha -r @-`.cwd(root).quiet();
  const workspace = async (slug: string, files: Record<string, string>) => {
    const directory = join(`${root}.ws`, `ws_${slug}`);
    await mkdir(`${root}.ws`, { recursive: true });
    await $`jj workspace add --name ${`ws_${slug}`} -r alpha ${directory}`
      .cwd(root)
      .quiet();
    for (const [name, text] of Object.entries(files))
      await writeFile(join(directory, name), text);
    await $`jj status`.cwd(directory).quiet();
  };
  const read = (name: string): Promise<string> =>
    Bun.file(join(root, name)).text();
  const onAlpha = (name: string): Promise<string> =>
    $`jj file show -r alpha ${name}`.cwd(root).text();
  const pending = (): Promise<string> =>
    $`jj diff --name-only`.cwd(root).text();
  return { root, workspace, read, onAlpha, pending };
}
const failure = (result: Awaited<ReturnType<typeof land>>) =>
  result.isErr() ? result.error : undefined;

test("workspaces land together as one commit, and an unrelated edit here stays uncommitted", async () => {
  const f = await fixture();
  await f.workspace("one", { "a.txt": "one\n" });
  await f.workspace("two", { "c [odd] name.txt": "two\n" });
  await writeFile(join(f.root, "b.txt"), "mine\n");
  const result = await land(f.root, ["one", "ws_two"], "both", false);
  expect(failure(result)).toBeUndefined();
  expect(await f.onAlpha("a.txt")).toBe("one\n");
  expect(await f.read("c [odd] name.txt")).toBe("two\n");
  expect(await f.pending()).toBe("b.txt\n");
  expect(await Bun.file(join(f.root, ".jj/land-release.json")).exists()).toBe(
    false,
  );
  const log =
    await $`jj log --no-graph -r ${"::alpha & ~root()"} -T description`
      .cwd(f.root)
      .text();
  expect(log).toBe("both\nbase\n");
});

test("a workspace older than alpha does not take back what landed since", async () => {
  const f = await fixture();
  await f.workspace("late", { "a.txt": "late\n" });
  await f.workspace("first", { "b.txt": "first\n" });
  expect(failure(await land(f.root, ["first"], "1", false))).toBeUndefined();
  expect(failure(await land(f.root, ["late"], "2", false))).toBeUndefined();
  expect(await f.onAlpha("b.txt")).toBe("first\n");
  expect(await f.onAlpha("a.txt")).toBe("late\n");
});

test("a renamed file leaves no copy under its old name", async () => {
  const f = await fixture();
  await f.workspace("moved", {});
  const directory = join(`${f.root}.ws`, "ws_moved");
  await rename(join(directory, "a.txt"), join(directory, "z.txt"));
  await $`jj status`.cwd(directory).quiet();
  expect(failure(await land(f.root, ["moved"], "move", false))).toBeUndefined();
  expect(await f.read("z.txt")).toBe("a\n");
  expect(await Bun.file(join(f.root, "a.txt")).exists()).toBe(false);
  expect(await f.pending()).toBe("");
});

test("a conflict with alpha is refused and nothing is taken", async () => {
  const f = await fixture();
  await f.workspace("one", { "a.txt": "one\n" });
  await f.workspace("two", { "a.txt": "two\n" });
  expect(failure(await land(f.root, ["one"], "1", false))).toBeUndefined();
  expect(failure(await land(f.root, ["two"], "2", false))?._tag).toBe(
    "WorkspaceNotLandable",
  );
  expect(await f.read("a.txt")).toBe("one\n");
  expect(await f.pending()).toBe("");
});

test("a path also edited here, or in another named workspace, is refused by name", async () => {
  const f = await fixture();
  await f.workspace("one", { "a.txt": "one\n" });
  await f.workspace("two", { "a.txt": "two\n" });
  expect(failure(await land(f.root, ["one", "two"], "x", false))).toMatchObject(
    {
      _tag: "PathsOverlap",
      paths: ["a.txt"],
    },
  );
  await writeFile(join(f.root, "a.txt"), "mine\n");
  expect(failure(await land(f.root, ["one"], "x", false))?.message).toContain(
    "this checkout: a.txt",
  );
  expect(await f.read("a.txt")).toBe("mine\n");
});

test("a refused commit leaves this checkout as it was", async () => {
  const f = await fixture();
  await f.workspace("one", { "a.txt": "bad\n", "new.txt": "new\n" });
  expect(failure(await land(f.root, ["one"], "x", false))?._tag).toBe(
    "CommitRefused",
  );
  expect(await f.read("a.txt")).toBe("a\n");
  expect(await Bun.file(join(f.root, "new.txt")).exists()).toBe(false);
  expect(await f.pending()).toBe("");
});

test("a preview, an empty workspace and an unknown one change nothing here", async () => {
  const f = await fixture();
  await f.workspace("one", { "a.txt": "one\n" });
  await f.workspace("empty", {});
  expect(failure(await land(f.root, ["one"], "", true))).toBeUndefined();
  expect(await f.read("a.txt")).toBe("a\n");
  expect(failure(await land(f.root, ["empty"], "x", false))?.message).toContain(
    "no change against alpha",
  );
  expect(failure(await land(f.root, ["gone"], "x", false))?.message).toContain(
    "no workspace at",
  );
});
