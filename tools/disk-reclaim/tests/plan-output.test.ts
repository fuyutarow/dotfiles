import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonOf } from "@dotfiles/shared/src/zod.ts";
import { Plan } from "#src/model.ts";
import { cliEnv } from "#tests/fixtures/cli-env.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";

// Include fixture setup and cleanup around the child's existing 10-second deadline.
test("native plan CLI drains a large JSON document before exiting", async () => {
  const root = tempRoot("reclaim-large-plan-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const env = await cliEnv(root);
  const graveyard = join(root, "graveyard");
  const records: string[] = [];
  for (let n = 0; n < 500; n++) {
    const payload = join(graveyard, `item-${n}-${"fixture".repeat(20)}`);
    mkdirSync(payload, { recursive: true });
    records.push(`2000-01-01T00:00:00Z\t/original/${n}\t${payload}`);
  }
  writeFileSync(join(graveyard, ".record"), `${records.join("\n")}\n`);
  const child = Bun.spawn(
    [
      process.execPath,
      join(REPO_ROOT, "tools/disk-reclaim/src/reclaim.ts"),
      "plan",
      "rip-expire",
      "--json",
    ],
    {
      env: {
        ...env,
        RIP_GRAVEYARD: graveyard,
        RECLAIM_TEST_PROC_ROOT: env.RECLAIM_UNIT_PROC_ROOT,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [output, error, exit] = await Promise.all([
    (async () => {
      await Bun.sleep(500);
      return new Response(child.stdout).text();
    })(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, error).toBe(0);
  expect(output.length).toBeGreaterThan(65536);
  const parsed = jsonOf(Plan).safeParse(output);
  expect(parsed.success).toBe(true);
  expect(
    parsed.success
      ? parsed.data.targets[0]?.candidates.filter((candidate) =>
          candidate.id.includes("item-"),
        )
      : [],
  ).toHaveLength(500);
}, 30_000);
