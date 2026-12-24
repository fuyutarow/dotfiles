import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDataframe } from "#src/build-dataframe.ts";
import { render } from "#src/format.ts";
import {
  hasBareUnavailable,
  renderUnavailable,
  roles,
  unavailable,
} from "#src/ansi.ts";
import { observed, renderField } from "#src/field-state.ts";
import { diskSegment, tmpSegment } from "#src/storage-display.ts";
import { formatBytes } from "#src/host-display.ts";
import { codexRateSegment, jevUsageSegment } from "#src/provider-display.ts";
import { routeLines } from "#src/dispatch-display.ts";

const root = await mkdtemp(join(tmpdir(), "na-with-reason-"));
afterAll(() => rm(root, { recursive: true, force: true }));
const plain = (text: string) =>
  text.replaceAll(
    new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "gu"),
    "",
  );
const expectReason = (text: string) => {
  expect(plain(text)).not.toMatch(/\bn\/a\b(?! \()/u);
  expect(hasBareUnavailable(text)).toBe(false);
};

test("unavailable values have one mandatory reason-bearing renderer", () => {
  const reasonRequired: undefined extends Parameters<
    typeof roles.unavailable
  >[1]
    ? false
    : true = true;
  expect(reasonRequired).toBe(true);
  // This assignment fails typechecking if the reason parameter becomes optional again.
  const required: Parameters<typeof roles.unavailable> = [
    "field",
    unavailable("timeout"),
  ];
  expect(plain(roles.unavailable(...required))).toBe("field n/a (timeout)");
  for (const why of ["timeout", "", "  ", "sampler returned n/a"]) {
    expectReason(renderUnavailable(unavailable(why)));
    expectReason(renderField("field", observed(undefined, why)));
  }
  for (const state of [
    { kind: "fresh", value: "n/a" },
    { kind: "stale", value: "CPU n/a", age: 1000 },
  ] as const) {
    const rendered = renderField("field", state);
    expectReason(rendered);
    expect(plain(rendered)).toContain("stored value has no unavailable reason");
  }
  for (const text of [
    "n/a",
    "name n/a · x",
    "\u001B[38;5;178mn/a\u001B[0m",
    "n/a ()",
  ])
    expect(hasBareUnavailable(text)).toBe(true);
});

test("every unavailable leaf and every layout carries reasons, including retained fields", async () => {
  const frame = await buildDataframe(
    { cwd: root },
    { ownerSnapshot: Promise.resolve(undefined) },
  );
  const outputs = [
    diskSegment({
      kind: "reading",
      label: "disk",
      usedG: 0,
      totalG: 0,
      freeG: Number.NaN,
    }),
    tmpSegment({
      kind: "reading",
      label: "tmp",
      freeG: 1,
      totalG: 2,
      inodeUsedPct: undefined,
    }),
    ...[-1, Number.NaN, Number.POSITIVE_INFINITY].map((bytes) =>
      formatBytes(bytes),
    ),
    codexRateSegment(undefined),
    codexRateSegment({ windows: [], mtimeMs: 0 }),
    jevUsageSegment(undefined),
    ...routeLines(
      [
        {
          alive: true,
          label: "worker",
          choice: "terra",
          dispatcherSession: "s",
          displayId: undefined,
          pickSource: "fixture",
          phase: undefined,
          workerSession: undefined,
          markerCostUsd: undefined,
          secs: undefined,
          doing: undefined,
        },
      ],
      "s",
    ),
    renderField("field", {
      kind: "stale",
      value: renderUnavailable(unavailable("timeout")),
      age: 1000,
    }),
  ];
  for (const layout of [
    undefined,
    "location",
    "session",
    "shared",
    "block",
  ] as const)
    outputs.push(render(frame, layout === undefined ? {} : { layout }));
  for (const output of outputs) expectReason(output);
});
