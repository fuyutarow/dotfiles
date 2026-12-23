import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexProblems } from "#root/lint-skills-index.ts";

const root = await mkdtemp(join(tmpdir(), "skills-index-"));
afterAll(() => rm(root, { recursive: true, force: true }));
const skill = (name: string): Promise<number> =>
  Bun.write(
    join(root, "agents/skills", name, "SKILL.md"),
    `---\nname: ${name}\n---\n`,
  );

test("a skill missing from the catalog and a copy of a third-party one are both named", async () => {
  await Bun.write(
    join(root, "agents/skills.thirdparty.toml"),
    'cli_version = "1.0.0"\n\n[[skills]]\nsource = "someone/skills"\nskill = "borrowed"\n',
  );
  await Bun.write(
    join(root, "agents/skills/README.md"),
    "- [ours](ours/)\n- [borrowed](borrowed/)\n",
  );
  await skill("ours");
  expect(await indexProblems(root)).toStrictEqual([]);
  await skill("forgotten");
  await skill("borrowed");
  const found = (await indexProblems(root)).toSorted();
  expect(found).toHaveLength(2);
  expect(found[0]).toContain("README.md: forgotten");
  expect(found[1]).toContain('third-party skill "borrowed"');
});
