import { expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT } from "#src/repo-root.ts";

test("everything written reaches a slow reader, and work left running does not hold the program", async () => {
  const program = `
    import { leave } from ${JSON.stringify(join(REPO_ROOT, "tools/shared/src/leave.ts"))};
    setInterval(() => {}, 1000);
    process.stdout.write("x".repeat(3_000_000));
    await leave(7);`;
  const child = Bun.spawn([process.execPath, "-e", program], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  await Bun.sleep(500);
  expect((await child.stdout.text()).length).toBe(3_000_000);
  expect(await child.exited).toBe(7);
});
