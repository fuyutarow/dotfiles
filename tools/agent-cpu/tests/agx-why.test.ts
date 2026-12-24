import { expect, test } from "bun:test";
import { workers } from "#src/agents.ts";

test.each([
  ["/no/such/agx", "not installed"],
  ["false", "exit 1"],
  ["echo", "unknown answer"],
  // Its arguments are not numbers, so it ends at once with its own refusal.
  ["sleep", "exit 1"],
])("an agx that is %s is told apart: %s", async (agx, why) => {
  expect(await workers({ agx, timeout: 5000 })).toStrictEqual({
    rows: null,
    why,
  });
});
