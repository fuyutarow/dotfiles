import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { shellFindings } from "#root/lint-no-new-bash.ts";

const home = await mkdtemp(join(tmpdir(), "lint-bash-"));
afterAll(() => rm(home, { recursive: true, force: true }));
const lines = (n: number): string => "echo ok\n".repeat(n);
const shell = (n: number): string => `#!/bin/sh\n${lines(n - 1)}`;

let root = "";
let count = 0;
const write = (path: string, text: string): Promise<number> =>
  Bun.write(join(root, path), text);
const commit = (): Promise<unknown> => $`jj commit -m step`.cwd(root).quiet();
const base = async (): Promise<string> =>
  (
    await $`jj log --no-graph -r 'description(substring:"base")' -T commit_id`
      .cwd(root)
      .text()
  ).trim();
const findings = async (): Promise<string[]> =>
  shellFindings(root, await base());

beforeEach(async () => {
  root = join(home, String((count += 1)));
  await mkdir(root);
  await $`jj git init --quiet`.cwd(root).quiet();
  await write("legacy.sh", shell(20));
  await write("edge.sh", shell(12));
  await write("boot.sh", `# shim: bootstrap\n${lines(3)}`);
  await $`jj commit -m base`.cwd(root).quiet();
});

test("a script over the limit may shrink but not grow", async () => {
  expect(await findings()).toStrictEqual([]);
  await write("legacy.sh", shell(19));
  expect(await findings()).toStrictEqual([]);
  await write("legacy.sh", shell(21));
  await write("edge.sh", shell(13));
  const found = (await findings()).join("\n");
  expect(found).toContain("legacy.sh:");
  expect(found).toContain("edge.sh:");
});

test("growth in an earlier commit of the same push is found", async () => {
  await write("legacy.sh", shell(30));
  await commit();
  await write("other.txt", "later\n");
  await commit();
  expect((await findings()).join("\n")).toContain("legacy.sh:");
});

test("a new file may hold 12 lines of shell, and any length of something else", async () => {
  await write("new.sh", shell(12));
  await write("long.ts", "const answer = 42;\n".repeat(30));
  expect(await findings()).toStrictEqual([]);
  await write("new.sh", shell(13));
  expect((await findings()).join("\n")).toContain("new.sh:");
});

test("splitting a script into several new files is one finding", async () => {
  await write("one.sh", shell(8));
  await write("two.sh", shell(8));
  expect((await findings()).join("\n")).toContain("16 lines across 2 files");
});

test("a moved script is compared with itself; a copied one is new", async () => {
  await mkdir(join(root, "moved"));
  await rename(join(root, "legacy.sh"), join(root, "moved/legacy.sh"));
  expect(await findings()).toStrictEqual([]);
  await write("legacy.sh", shell(20));
  expect((await findings()).join("\n")).toContain("moved/legacy.sh:");
});

test("a bootstrap script may grow, but a new one cannot exempt itself", async () => {
  await write("boot.sh", `# shim: bootstrap\n${lines(20)}`);
  await write("vendor.sh", `# managed by herdr\n${lines(20)}`);
  expect(await findings()).toStrictEqual([]);
  await write("new.sh", `# shim: bootstrap\n${lines(20)}`);
  expect((await findings()).join("\n")).toContain("new.sh:");
});

test("a symlink counts as its declaration, not as the script it names", async () => {
  await symlink("legacy.sh", join(root, "link.sh"));
  expect(await findings()).toStrictEqual([]);
});
