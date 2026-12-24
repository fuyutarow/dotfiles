import { expect, test } from "bun:test";
import { receiptFailure, receiptRefusal } from "#src/auto-reindex-receipt.ts";

const refused = {
  startedAt: "2026-11-25T20:09:00Z",
  pid: 1,
  requestedHead: "ae61",
  endedAt: "2026-11-25T20:10:03Z",
  exitCode: 4,
  stderrTail:
    "PLAN: 1194 files\nCHARGE: full rebuild\nPLAN REFUSED: a.json: dump/data candidate 155251 bytes > data-file limit 65536\nTop contributors (informational):\nsrc (.ts, text): 10 chunks\n",
};

test("a refused reindex at this HEAD is named by its refusal line, not its informational tail", () => {
  expect(receiptFailure(refused, "ae61")).toBe(
    "exit 4: PLAN REFUSED: a.json: dump/data candidate 155251 bytes > data-file limit 65536",
  );
});

test("a failure at another HEAD, a success, or no receipt is not this HEAD's failure", () => {
  expect(receiptFailure(refused, "b000")).toBeUndefined();
  expect(receiptFailure(refused, null)).toBeUndefined();
  expect(receiptFailure({ ...refused, exitCode: 0 }, "ae61")).toBeUndefined();
  expect(receiptFailure(undefined, "ae61")).toBeUndefined();
});

test("the refusal the supervisor read is the reason, even when the tail no longer holds it", () => {
  const cut = {
    ...refused,
    stderrTail:
      "itignore/exclude_patterns; est_chunks 121384 > 50000\n- 'sources/a.json'\n",
    refusal:
      "PLAN REFUSED: aggregate candidate bytes 110887716 exceed the 40000000 limit by 70887716",
  };
  expect(receiptFailure(cut, "ae61")).toBe(
    "exit 4: PLAN REFUSED: aggregate candidate bytes 110887716 exceed the 40000000 limit by 70887716",
  );
  expect(receiptRefusal(cut, "ae61")).toBe(cut.refusal);
});

test("a receipt written before the refusal was recorded finds it in the tail, not the last file", () => {
  const legacy = {
    ...refused,
    stderrTail:
      "itignore/exclude_patterns must exclude it; aggregate candidate bytes 110887716 > 40000000 (budget); exclusions are inadequate\nPLAN WARNINGS: x\n- 'sources/checks/edit.json'\n",
  };
  expect(receiptFailure(legacy, "ae61")).toBe(
    "exit 4: aggregate candidate bytes 110887716 > 40000000 (budget); exclusions are inadequate",
  );
});

test("only a refusal at this HEAD is a refusal", () => {
  expect(receiptRefusal(refused, "ae61")).toBe(
    "PLAN REFUSED: a.json: dump/data candidate 155251 bytes > data-file limit 65536",
  );
  expect(receiptRefusal(refused, "b000")).toBeUndefined();
  expect(
    receiptRefusal(
      { ...refused, exitCode: 1, stderrTail: "daemon gone\n" },
      "ae61",
    ),
  ).toBeUndefined();
});

test("without a refusal line the last stderr line is the reason", () => {
  expect(
    receiptFailure(
      { ...refused, exitCode: 1, stderrTail: "x\ndaemon gone\n\n" },
      "ae61",
    ),
  ).toBe("exit 1: daemon gone");
});
