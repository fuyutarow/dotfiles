// Where the scripts lie that tasks run: reported until the day the line names, and one reason covers a folder.
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTRACT = fileURLToPath(
  import.meta.resolve("#scripts/mise-contract.ts"),
);
const scratch = await mkdtemp(join(tmpdir(), "mise-contract-place-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

async function report(waivers: string): Promise<string[]> {
  const root = await mkdtemp(join(scratch, "repo-"));
  for (const path of [
    "scripts/a.ts",
    "scripts/b.ts",
    "config/zsh/c.ts",
    "tools/d.ts",
    ".publishing/publish.ts",
    "src/e.test.ts",
    "apps/tests/f.ts",
  ])
    await Bun.write(join(root, path), "");
  await Bun.write(
    join(root, "mise.toml"),
    `${waivers}
[tasks]
one = "bun scripts/a.ts --fast"
two = 'bun "\${MISE_PROJECT_ROOT}/scripts/b.ts" && bun ./config/zsh/c.ts'
three = "bun tools/d.ts && bun .publishing/publish.ts push"
four = "bun test src/e.test.ts apps/tests/f.ts && echo scripts/told.ts && bun scripts/absent.ts"
`,
  );
  const child = Bun.spawn([process.execPath, CONTRACT, root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return (await child.stdout.text())
    .split("\n")
    .filter((line) => line.includes("place:"));
}

test("scripts outside tools/ are reported by folder, with the day of refusal, and are no failure", async () => {
  const lines = await report("");
  expect(lines).toHaveLength(2);
  expect(lines.every((line) => line.startsWith("WARN "))).toBe(true);
  expect(lines.join("\n")).toContain(
    "place:scripts — 2 script(s) that tasks run lie outside tools/ (scripts/a.ts scripts/b.ts); refused from 20",
  );
  expect(lines.join("\n")).toContain("place:config — 1 script(s)");
});

test("one reason covers a folder; without a reason it covers nothing", async () => {
  const lines = await report(
    "# mise-contract: waive place:config -- beside the settings they apply\n# mise-contract: waive place:scripts",
  );
  expect(lines).toContain("WAIVE place:config (1 script(s))");
  expect(lines.join("\n")).toContain("waiver for 'place:scripts' has no");
  expect(lines.join("\n")).toContain("WARN  place:scripts — 2 script(s)");
});

test("a waiver that covers no script is named", async () => {
  expect(
    await report("# mise-contract: waive place:apps -- kept with the app"),
  ).toContain("WARN  waiver 'place:apps' covers no script — remove it");
});
