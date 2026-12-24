import { expect, test } from "bun:test";
import { buildDataframe } from "#src/build-dataframe.ts";
import type { OwnerState } from "#src/owner-state.ts";

test("an item says its age only past its collection interval plus 30 s; the GPU counts from its reading", async () => {
  const now = Temporal.Now.instant().epochMilliseconds;
  const saved = (secs: number, value: unknown = {}) => ({
    at: now - secs * 1000,
    value,
  });
  const snapshot: OwnerState = {
    schema: 1,
    fields: {
      cpuPct: saved(40, { value: 1 }),
      jevUsage: saved(300),
      dispatchWarning: saved(340),
      "repo:/sampled": saved(0, { branch: "main" }),
      "changes:/sampled": saved(160, { value: { add: 3, del: 1 } }),
      vram: saved(0, {
        value: { pct: 10, frac: "1/10G", measuredAt: now - 70_000 },
      }),
    },
  };
  const frame = await buildDataframe(
    { cwd: "/sampled/inside" },
    { ownerSnapshot: Promise.resolve(snapshot) },
  );
  expect([frame.branch, frame.add, frame.del]).toStrictEqual(["main", 3, 1]);
  expect(Object.keys(frame.ownerAges ?? {}).toSorted()).toStrictEqual([
    "cpu",
    "diff",
    "dispatch-warning",
    "gpu",
    "vram",
  ]);
  expect(frame.ownerAges?.["gpu"]).toBeGreaterThanOrEqual(70_000);
});
