import { expect, test } from "bun:test";
import { settledState } from "#src/ccc-index.ts";

test("a run that exits 0 after HEAD moved stays stale, so a catch-up is requested", () => {
  expect(settledState(0, "stale")).toBe("stale");
});

test("a run that exits 0 at an unmoved HEAD is complete", () => {
  expect(settledState(0, "complete")).toBe("complete");
});

test("a nonzero exit is failed whatever the worker recorded", () => {
  expect(settledState(4, "complete")).toBe("failed");
  expect(settledState(4, "stale")).toBe("failed");
});

test("an exit 0 that left the request pending is failed: the worker never settled it", () => {
  expect(settledState(0, "pending")).toBe("failed");
});
