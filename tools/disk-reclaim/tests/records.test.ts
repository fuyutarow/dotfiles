import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fingerprint, recordsFromPlan } from "#src/records.ts";
import { Plan } from "#src/model.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";

test("plan candidates become one flat record with allocation and holder facts", async () => {
  const root = tempRoot("reclaim-records-plan-");
  const path = join(root, "candidate");
  mkdirSync(path);
  const parsedPlan = Plan.safeParse({
    schema: "reclaim.plan/1",
    host: "fixture-host",
    generated_at: "2026-10-11T00:00:00Z",
    mode: "plan",
    headroom: { drives: [] },
    targets: [
      {
        name: "builds",
        tier: "blind",
        available: true,
        skip_reason: null,
        exit: null,
        candidates: [
          {
            id: "fixture",
            path,
            verdict: "RECLAIM",
            reason: "regenerable build output",
            checks: [
              { name: "not in use", ok: true, detail: "no open holders" },
            ],
            bytes: 4096,
            bytes_kind: "freed_now",
            action: { kind: "delete", argv: [] },
            result: null,
          },
        ],
        totals: { reclaim: 1, ask: 0, keep: 0 },
      },
    ],
    totals: { reclaim_bytes: 4096, ask_bytes: 0, freed_bytes: null },
    receipt: null,
  });
  expect(parsedPlan.success).toBe(true);
  if (!parsedPlan.success) return;
  const rows = await recordsFromPlan(parsedPlan.data);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    target: "builds",
    host: "fixture-host",
    path,
    bytes_allocated: 4096,
    regen: true,
    holders: [],
    verdict: "safe",
  });
  expect(rows[0]?.fingerprint).toStrictEqual(await fingerprint(path));
  const ripPlan = structuredClone(parsedPlan.data);
  const firstTarget = ripPlan.targets[0];
  const firstCandidate = firstTarget?.candidates[0];
  if (firstTarget === undefined || firstCandidate === undefined) return;
  firstTarget.name = "rip-expire";
  firstTarget.tier = "blind";
  firstCandidate.id = "rip graveyard: expired-entry";
  const ripRows = await recordsFromPlan(ripPlan);
  expect(ripRows[0]).toMatchObject({
    target: "rip-expire",
    verdict: "safe",
    regen: false,
  });
  rmSync(root, { recursive: true, force: true });
});
