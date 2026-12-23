import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { commit } from "#root/commit.ts";
import { push } from "#root/push.ts";

// Each case builds a remote and real jj checkouts.
setDefaultTimeout(60_000);
process.env["JJ_USER"] = "Fixture";
process.env["JJ_EMAIL"] = "fixture@example.test";
const scratch = await mkdtemp(join(tmpdir(), "push-test-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

async function remoteWith(files: Record<string, string>) {
  const home = await mkdtemp(join(scratch, "case-"));
  const seed = join(home, "seed");
  const origin = join(home, "origin.git");
  await $`jj git init --colocate ${seed}`.quiet();
  for (const [name, text] of Object.entries(files))
    await Bun.write(join(seed, name), text);
  await $`jj commit -m base`.cwd(seed).quiet();
  await $`jj bookmark create alpha -r @-`.cwd(seed).quiet();
  await $`git init --quiet --bare ${origin}`.quiet();
  await $`jj git remote add origin ${origin}`.cwd(seed).quiet();
  await $`jj git push --remote origin --bookmark alpha`.cwd(seed).quiet();
  const clone = async (name: string): Promise<string> => {
    const at = join(home, name);
    await $`jj git clone --colocate ${origin} ${at}`.quiet();
    await $`jj bookmark track alpha@origin`.cwd(at).nothrow().quiet();
    await $`jj new alpha@origin`.cwd(at).quiet();
    return at;
  };
  const published = async (name: string): Promise<string> =>
    $`git --git-dir ${origin} show alpha:${name}`.quiet().text();
  const log = async (): Promise<string[]> =>
    (await $`git --git-dir ${origin} log --format=%s alpha`.quiet().text())
      .trim()
      .split("\n");
  return { clone, published, log };
}
const session = (title: string, id: string) =>
  `${title}\n\nClaude-Session: https://example.test/${id}\n`;
const passes = () => Promise.resolve(true);
const tag = (result: Awaited<ReturnType<typeof push>>) =>
  result.isErr() ? result.error._tag : undefined;

test("commit records the named files alone, both names of a rename, and moves no shared bookmark", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const at = await origin.clone("one");
  await rename(join(at, "a.txt"), join(at, "z.txt"));
  await Bun.write(join(at, "b.txt"), "mine, unfinished\n");
  expect((await commit(at, "move a", ["z.txt"])).isOk()).toBe(true);
  expect(await $`jj diff --name-only -r @`.cwd(at).text()).toBe("b.txt\n");
  expect(await $`jj file list -r @-`.cwd(at).text()).toBe("b.txt\nz.txt\n");
  const alpha = await $`jj log --no-graph -r alpha -T description`
    .cwd(at)
    .text();
  expect(alpha).toBe("base\n");
  const missing = await commit(at, "x", ["nope.txt"]);
  expect(missing.isErr() && missing.error.message).toBe(
    "no change at nope.txt",
  );
  const all = await commit(at, "x", ["."]);
  expect(all.isErr() && all.error.message).toContain("name the files");
});

test("push checks the tree that leaves, on the newest alpha, without the files left uncommitted", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  expect(tag(await push(one, passes))).toBeUndefined();
  await Bun.write(join(two, "b.txt"), "two\n");
  await commit(two, "two", ["b.txt"]);
  await Bun.write(join(two, "note.txt"), "unfinished\n");
  const seen: Record<string, string | boolean> = {};
  const result = await push(two, async (tree) => {
    seen["a"] = await Bun.file(join(tree, "a.txt")).text();
    seen["b"] = await Bun.file(join(tree, "b.txt")).text();
    seen["note"] = await Bun.file(join(tree, "note.txt")).exists();
    return true;
  });
  expect(tag(result)).toBeUndefined();
  expect(seen).toStrictEqual({ a: "one\n", b: "two\n", note: false });
  expect(await origin.log()).toStrictEqual(["two", "one", "base"]);
  expect(await Bun.file(join(two, "note.txt")).text()).toBe("unfinished\n");
  expect(await $`jj workspace list`.cwd(two).text()).not.toContain("push-");
});

test("a refused tree reaches nobody", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const at = await origin.clone("one");
  await Bun.write(join(at, "a.txt"), "broken\n");
  await commit(at, "broken", ["a.txt"]);
  expect(tag(await push(at, () => Promise.resolve(false)))).toBe("TreeRefused");
  expect(await origin.log()).toStrictEqual(["base"]);
  expect(
    await $`jj log --no-graph -r alpha -T description`.cwd(at).text(),
  ).toBe("base\n");
});

test("when someone pushes during the check, the new tree is checked again and pushed", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  await Bun.write(join(two, "b.txt"), "two\n");
  await commit(two, "two", ["b.txt"]);
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  const checked: string[] = [];
  const result = await push(one, async (tree) => {
    checked.push(await Bun.file(join(tree, "b.txt")).text());
    if (checked.length === 1) await push(two, passes);
    return true;
  });
  expect(tag(result)).toBeUndefined();
  expect(checked).toStrictEqual(["b\n", "two\n"]);
  expect(await origin.log()).toStrictEqual(["one", "two", "base"]);
});

test("a conflict with alpha leaves no conflict marker here and nothing on alpha", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  await push(one, passes);
  await Bun.write(join(two, "a.txt"), "two\n");
  await commit(two, "two", ["a.txt"]);
  expect(tag(await push(two, passes))).toBe("DoesNotFit");
  expect(await Bun.file(join(two, "a.txt")).text()).toBe("two\n");
  expect(await origin.log()).toStrictEqual(["one", "base"]);
});

test("another session's unpushed commit is named, not published; put above, it stays", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const at = await origin.clone("shared");
  await Bun.write(join(at, "a.txt"), "theirs\n");
  await commit(at, session("theirs, wrong", "s1"), ["a.txt"]);
  await Bun.write(join(at, "b.txt"), "mine\n");
  await commit(at, session("mine", "s2"), ["b.txt"]);
  const refused = await push(at, passes);
  expect(tag(refused)).toBe("OthersUnpushed");
  expect(refused.isErr() && refused.error.message).toContain("theirs, wrong");
  expect(await origin.log()).toStrictEqual(["base"]);
});

test("a pending tool change becomes a version in the commit that leaves", async () => {
  const origin = await remoteWith({
    "tools/demo/package.json":
      '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n',
  });
  const at = await origin.clone("one");
  await mkdir(join(at, "tools/demo/.changes"), { recursive: true });
  await Bun.write(
    join(at, "tools/demo/.changes/say-hello.md"),
    "---\nbump: minor\n---\n\nIt says hello.\n",
  );
  await commit(at, "demo says hello", ["tools"]);
  // A refused tree leaves the change pending, not half released.
  expect(tag(await push(at, () => Promise.resolve(false)))).toBe("TreeRefused");
  const result = await push(at, passes);
  expect(result.isErr() ? result.error.message : "").toBe("");
  expect(await origin.published("tools/demo/package.json")).toContain("1.1.0");
  expect(await origin.published("tools/demo/CHANGELOG.md")).toContain(
    "It says hello.",
  );
  expect(await origin.log()).toStrictEqual([
    "Release demo 1.1.0",
    "demo says hello",
    "base",
  ]);
  // Here too the change is a release now: a second push has nothing left to do.
  expect(await Bun.file(join(at, "tools/demo/CHANGELOG.md")).exists()).toBe(
    true,
  );
  const again = await push(at, passes);
  expect(again.isOk() && again.value).toBeUndefined();
});

test("nothing to push is no failure", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const result = await push(await origin.clone("one"), passes);
  expect(result.isOk() && result.value).toBeUndefined();
});
