import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { miseTasks } from "#src/mise-tasks.ts";

async function tasksWith(include: string) {
  const root = await mkdtemp(join(tmpdir(), "mise-tasks-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  await Bun.write(
    join(root, "mise.toml"),
    `[task_config]\nincludes = ["${include}"]\n[tasks]\nown = "true"\n`,
  );
  return await miseTasks(root);
}
const REF = "0".repeat(40);

test("the shared tasks that a repository names by a commit are known by name", async () => {
  for (const path of ["for-typescript", "publishing/tasks.toml"]) {
    const tasks = await tasksWith(
      `git::https://github.com/fuyutarow/dotfiles.git//standard-presets/${path}?ref=${REF}`,
    );
    const names = new Set(Object.keys(tasks.unwrapOr({})));
    expect(
      ["own", "commit", "push", "push:check"].filter(
        (name) => !names.has(name),
      ),
    ).toStrictEqual([]);
  }
});

test("another remote include is not taken for one that holds no tasks", async () => {
  const tasks = await tasksWith(
    `git::https://example.test/other.git//tasks.toml?ref=${REF}`,
  );
  expect(tasks.isErr()).toBe(true);
});
