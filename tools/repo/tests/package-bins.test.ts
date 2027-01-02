import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageBinProblems } from "#root/lint-package-bins.ts";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0))
    await rm(path, { recursive: true, force: true });
});

test("package bin targets must be executable and start with a shebang", async () => {
  const root = await mkdtemp(join(tmpdir(), "land-bin-test-"));
  temporary.push(root);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ bin: { sample: "src/main.ts" } }),
  );
  const target = join(root, "src/main.ts");
  await writeFile(target, "#!/usr/bin/env bun\nprocess.exit(0);\n");
  // executable-ok: the executable bit of the bin target is what is judged; nothing launches it
  await chmod(target, 0o755);
  expect(await packageBinProblems(root)).toStrictEqual([]);
  await chmod(target, 0o644);
  expect(await packageBinProblems(root)).toContain(
    "src/main.ts: target is not executable",
  );
  await writeFile(target, "process.exit(0);\n");
  // executable-ok: the executable bit of the bin target is what is judged; nothing launches it
  await chmod(target, 0o755);
  expect(await packageBinProblems(root)).toContain(
    "src/main.ts: target has no shebang",
  );
});
