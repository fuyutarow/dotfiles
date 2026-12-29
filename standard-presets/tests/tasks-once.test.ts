// A folder of task files has no order that one can rely on: of two definitions mise takes the last that the disk lists.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

test("no task is defined by two files of the folder that a repository names", async () => {
  const folder = join(REPO_ROOT, "standard-presets/for-typescript");
  const files = (await readdir(folder)).filter((name) =>
    name.endsWith(".toml"),
  );
  expect(files.length).toBeGreaterThan(1);
  const names = (
    await Promise.all(
      files.map(async (file) =>
        Object.keys(Bun.TOML.parse(await Bun.file(join(folder, file)).text())),
      ),
    )
  ).flat();
  expect(
    names.filter((name, index) => names.indexOf(name) !== index),
  ).toStrictEqual([]);
});
