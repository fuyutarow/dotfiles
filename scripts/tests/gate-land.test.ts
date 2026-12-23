import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { miseTasks } from "@dotfiles/shared/src/mise-tasks.ts";
import { z } from "@dotfiles/shared/src/zod.ts";

const ROOT = resolve(import.meta.dir, "../..");

test("pre-commit runs exactly the gate:land checks plus staged formatting", async () => {
  const declared = await miseTasks(ROOT);
  expect(declared.isOk()).toBe(true);
  if (!declared.isOk()) return;

  const parsed = z
    .looseObject({
      tasks: z.record(
        z.string(),
        z.looseObject({
          depends: z.array(z.string()).optional(),
          run: z.unknown().optional(),
        }),
      ),
    })
    .safeParse({ tasks: declared.value });
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const mise = parsed.data;
  const land = mise.tasks["gate:land"];
  const lint = mise.tasks["lint"];
  const hook = mise.tasks["hook:pre-commit"];

  expect(land).toBeDefined();
  expect(land?.run).toBeUndefined();
  expect(land?.depends).toEqual([
    "fmt:check",
    "lint",
    "lint:changesets",
    "lint:no-project-names",
  ]);
  expect(lint?.depends).toContain("lint:tool-changesets");
  expect(mise.tasks["lint:tool-changesets"]?.run).toBe(
    "bun scripts/lint-tool-changesets.ts",
  );
  expect(hook?.run).toBeUndefined();
  expect(hook?.depends).toEqual(["fmt:staged", "gate:land"]);
  expect(mise.tasks["check"]?.depends).toEqual(["fmt:check", "lint", "test"]);
});
