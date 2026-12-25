// The copy that agents run: bundled as skills:sync does it, in a folder with nothing of dotfiles beside it.
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleEntry } from "@dotfiles/shared/src/bundle-entry.ts";

const scratch = await mkdtemp(join(tmpdir(), "mise-contract-deployed-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const built = await bundleEntry(
  fileURLToPath(import.meta.resolve("#scripts/mise-contract.ts")),
);
if (!built.ok) expect.unreachable(built.error);
const deployed = join(scratch, "skills/wiring-mise-tasks/scripts/contract.ts");
await Bun.write(deployed, built.text);

async function contract(
  files: Record<string, string>,
  ...options: string[]
): Promise<{ out: string; code: number }> {
  const repo = await mkdtemp(join(scratch, "repo-"));
  for (const [name, text] of Object.entries(files))
    await Bun.write(join(repo, name), text);
  const child = Bun.spawn([process.execPath, deployed, ...options, repo], {
    cwd: repo,
    env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: repo },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { out: out + err, code };
}
const TASKS = ["fmt", "f", "fmt:check", "lint", "test", "up", "check"]
  .map((name) => `["${name}"]\nrun = "true"\n`)
  .join("");

const mise = (bun: string) =>
  `[tools]\nbun = "${bun}"\n[task_config]\nincludes = ["mise/tasks"]\n`;
const files = (includes: string) => ({
  "mise.toml": `[tools]\nbun = "1.5.0"\n[task_config]\nincludes = ${includes}\n`,
  "mise/tasks/a.toml": TASKS,
  ".publishing/tasks.toml":
    '["lint:publishing"]\nrun = "shasum -a 256 --check .publishing/SHA256SUMS"\n',
});

test("the deployed copy knows the house pin: a repository that holds it passes, another pin is named", async () => {
  const pin = Bun.TOML.parse(
    await Bun.file(
      fileURLToPath(import.meta.resolve("@dotfiles/mise.toml")),
    ).text(),
  );
  const [, house = ""] = /"bun":"([^"]+)"/u.exec(JSON.stringify(pin)) ?? [];
  const good = await contract({
    "mise.toml": mise(house),
    "mise/tasks/a.toml": TASKS,
  });
  expect(good.out).toContain(" 0 hard,");
  expect(good.code).toBe(0);
  const other = await contract({
    "mise.toml": mise("1.3"),
    "mise/tasks/a.toml": TASKS,
  });
  expect(other.out).toContain(`the house pin is bun = "${house}"`);
  expect(other.code).toBe(1);
});

test("the shared tasks are accepted first, and their tools are not the repository's to declare", async () => {
  const strict = ["--task-directory", "mise/tasks"];
  const first = await contract(
    files('[".publishing/tasks.toml", "mise/tasks"]'),
    ...strict,
  );
  expect(first.out).not.toContain("FAIL");
  const last = await contract(
    files('["mise/tasks", ".publishing/tasks.toml"]'),
    ...strict,
  );
  expect(last.out).toContain("FAIL  authority: task includes must be exactly");
});
