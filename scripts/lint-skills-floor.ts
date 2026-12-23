// `mise run lint:skills-floor`: skill-check's structural floor (F1/F4) and the listing budget over agents/skills.
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { isInstallResidue } from "#root/skills-declaration.ts";

const skills = join(REPO_ROOT, "agents/skills");
const directories: string[] = [];
for await (const name of new Bun.Glob("*/").scan({
  cwd: skills,
  onlyFiles: false,
}))
  if (!(await isInstallResidue(join(skills, name))))
    directories.push(join(skills, name));
const child = Bun.spawn(
  [
    process.execPath,
    join(REPO_ROOT, "tools/skill-check/src/skill-check.ts"),
    "--quiet",
    "--budget",
    join(REPO_ROOT, "agents/skills-listing-budget.json"),
    ...directories.toSorted(),
  ],
  { stdout: "inherit", stderr: "inherit", timeout: 300_000 },
);
process.exitCode = await child.exited;
