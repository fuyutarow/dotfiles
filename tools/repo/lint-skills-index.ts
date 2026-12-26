// `mise run lint:skills-index`: every agents/skills/<name>/SKILL.md is linked in the catalog, and none is a third-party one.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { consola } from "consola";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  readThirdPartyNames,
  skillFiles,
  thirdPartySkillFiles,
} from "#root/skills-declaration.ts";

export async function indexProblems(root: string): Promise<string[]> {
  const skills = join(root, "agents/skills");
  const catalog = await readFile(join(skills, "README.md"), "utf8");
  const declaration = await readThirdPartyNames(root);
  if (declaration.isErr()) return [declaration.error.message];
  const files = await skillFiles(skills);
  if (files.isErr()) return [files.error.message];
  return [
    ...thirdPartySkillFiles(files.value, declaration.value).map(
      ({ path, skill }) =>
        `third-party skill "${skill}" is under agents/skills: ${path}`,
    ),
    ...files.value
      .map(({ path }) => path.split("/").at(-2) ?? "")
      .filter((name) => !catalog.includes(`](${name}/)`))
      .map((name) => `not in agents/skills/README.md: ${name}`),
  ];
}

if (import.meta.main) {
  const problems = await indexProblems(REPO_ROOT);
  for (const problem of problems) consola.error(problem);
  if (problems.length === 0) consola.success("skills index complete");
  process.exitCode = problems.length === 0 ? 0 : 1;
}
