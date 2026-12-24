import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import {
  cpSync,
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { skillFiles } from "#root/skills-declaration.ts";
import {
  prepareSkillCopy,
  skillEntries,
  sourceDigester,
  unresolvedSkillImports,
} from "#root/skills-copy.ts";

test("copy refuses an agents symlink before creating the deployment target", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-copy-layout-"));
  using _home = {
    [Symbol.dispose]: () => {
      rmSync(home, { recursive: true, force: true });
    },
  };
  const source = join(home, "source");
  const target = join(home, "prepared");
  mkdirSync(source);
  const metadata = join(home, "metadata");
  mkdirSync(metadata);
  symlinkSync(metadata, join(source, "agents"));
  const result = await prepareSkillCopy(source, target);
  expect(result.isOk() ? "ok" : result.error.message).toContain(
    "nested agents/ entries are forbidden",
  );
  expect(existsSync(target)).toBe(false);
});

test("every bundled skill entry resolves in isolated Claude and Codex homes", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-copy-imports-"));
  using _home = {
    [Symbol.dispose]: () => {
      rmSync(home, { recursive: true, force: true });
    },
  };
  let count = 0;
  const files = await skillFiles(join(REPO_ROOT, "agents/skills"));
  for (const { path } of files.unwrap()) {
    const source = dirname(path);
    const prepared = join(home, "prepared", basename(source));
    const built = await prepareSkillCopy(source, prepared);
    expect(
      built.isOk(),
      built.isErr() ? built.error.message : "prepared copy",
    ).toBe(true);
    for (const base of [".claude/skills", ".agents/skills"]) {
      const target = join(home, base, basename(source));
      cpSync(prepared, target, { recursive: true });
      expect(lstatSync(target).isSymbolicLink()).toBe(false);
      expect(await unresolvedSkillImports(target)).toStrictEqual([]);
      count += (await skillEntries(target)).length;
    }
  }
  expect(count).toBeGreaterThan(0);
  process.stdout.write(
    `PASS: ${count} bundled entries; zero unresolved imports across both homes\n`,
  );
}, 120_000);

test("the gate rejects an unbundled 2026-10-24 hooks/zod.ts copy", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-copy-regression-"));
  using _home = {
    [Symbol.dispose]: () => {
      rmSync(home, { recursive: true, force: true });
    },
  };
  const source = join(REPO_ROOT, "agents/skills/writing-bun-scripts");
  for (const base of [".claude/skills", ".agents/skills"]) {
    const target = join(home, base, "writing-bun-scripts");
    expect((await prepareSkillCopy(source, target)).isOk()).toBe(true);
    const file = join(target, "scripts/script-check.ts");
    // Model a copy that bypassed bundling and restored the missing shared hook dependency.
    writeFileSync(
      file,
      'import { z } from "../../../hooks/zod.ts";\nexport { z };\n',
    );
    const failures = await unresolvedSkillImports(target);
    expect(
      failures.some(
        (failure) =>
          failure.includes("script-check.ts") &&
          failure.includes("../../../hooks/zod.ts"),
      ),
    ).toBe(true);
    process.stdout.write(`EXPECTED FAIL: ${failures.join("\n")}\n`);
  }
  // Repository tests are resources, not deployment entries: their imports stay unchanged.
  expect(
    readFileSync(join(source, "tests/script-check.test.ts"), "utf8"),
  ).toContain("bun:test");
});

test("bundler input digest includes transitive resolved modules and dereferenced resources", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-copy-inputs-"));
  using _home = {
    [Symbol.dispose]: () => {
      rmSync(home, { recursive: true, force: true });
    },
  };
  const source = join(REPO_ROOT, "agents/skills/writing-bun-scripts");
  const built = await prepareSkillCopy(source, join(home, "prepared"));
  expect(built.isOk()).toBe(true);
  if (built.isErr()) return;
  expect(built.value.inputs).toContain(join(REPO_ROOT, "agents/hooks/zod.ts"));
  expect(built.value.inputs).toContain(
    join(REPO_ROOT, "tools/shared/src/zod.ts"),
  );
  const extra = join(home, "extra.ts");
  writeFileSync(extra, "first\n");
  symlinkSync(extra, join(home, "prepared/linked-resource.txt"));
  const resourceBefore = await sourceDigester()(join(home, "prepared"), []);
  const inputs = [...built.value.inputs, extra];
  const before = await sourceDigester()(source, inputs);
  expect(before).toBeDefined();
  expect(await sourceDigester()(source, inputs)).toBe(before);
  writeFileSync(extra, "second\n");
  expect(await sourceDigester()(join(home, "prepared"), [])).not.toBe(
    resourceBefore,
  );
  expect(await sourceDigester()(source, inputs)).not.toBe(before);
  rmSync(extra);
  expect(await sourceDigester()(source, inputs)).toBeUndefined();
});
