// `mise run lint:skills-floor` — skill-check's structural floor (F1/F4) over the current skills.
//
// It used to scan `agents/skills/*/` in the working tree. In this shared checkout another session's
// half-written skill counted toward the listing budget and refused every other session's commit
// (2026-10-01: 75 skills / 65619 chars against a 65242 ceiling, from keeping-research-notebooks
// alone). wiring-repositories HOOK-1c: the commit gate judges only what is committed. So the index
// copy of agents/skills/ and the budget file are exported to a temp dir and checked there.
// J1 jj mode exports BASE with only selected REV paths overlaid; unrelated WIP is excluded.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cp, copyFile, mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { Result } from "@dotfiles/shared/src/result.ts";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  isInstallResidue,
  readDeclaration,
  skillFiles,
  thirdPartySkillFiles,
} from "#root/skills-declaration.ts";
import { withoutNodeModules } from "#root/skills-copy.ts";
import {
  jjCandidate,
  jjContext,
  jjExport,
} from "@dotfiles/skill-wiring-mise-tasks/scripts/jj-precommit.ts";

const BUDGET = "agents/skills-listing-budget.json";
const run = async (cmd: string[], stdin?: Uint8Array) => {
  const child = Bun.spawn(cmd, {
    stdin,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
  ]);
  return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
};

async function copyWorktreeInputs(
  root: string,
  destination: string,
): Promise<string | undefined> {
  const sourceSkills = join(root, "agents/skills");
  const candidateSkills = join(destination, "agents/skills");
  await mkdir(candidateSkills, { recursive: true });
  for await (const directory of new Bun.Glob("*/").scan({
    cwd: sourceSkills,
    onlyFiles: false,
  })) {
    if (await isInstallResidue(join(sourceSkills, directory))) continue;
    await cp(join(sourceSkills, directory), join(candidateSkills, directory), {
      recursive: true,
      dereference: true,
      filter: withoutNodeModules,
    });
  }
  for (const path of [BUDGET, "agents/skills.thirdparty.toml"]) {
    const source = join(root, path);
    if (
      (
        await Result.tryPromise({
          try: () => stat(source),
          catch: (e: unknown) => e,
        })
      ).isErr()
    )
      return path;
    const target = join(destination, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  }
  return undefined;
}

const tmp = await mkdtemp(join(tmpdir(), "skills-floor-"));
const context = await jjContext();
const listed =
  context === undefined && process.env["SKILLS_LINT_WORKTREE"] !== "1"
    ? await run([
        "bun",
        "scripts/tracked-files.ts",
        "--git-index",
        "--expect-non-empty",
        "agents/skills",
        "agents/skills.thirdparty.toml",
        BUDGET,
      ])
    : undefined;
if (listed !== undefined && listed.exitCode !== 0) {
  process.stderr.write(
    "lint-skills-floor: tracked-files failed: " +
      listed.stderr.toString().trim() +
      "\n",
  );
  process.exit(2);
}
if (context !== undefined) {
  await jjExport(
    context,
    tmp,
    new Map(
      [...(await jjCandidate(context))].filter(
        ([path]) =>
          path.startsWith("agents/skills/") ||
          path === BUDGET ||
          path === "agents/skills.thirdparty.toml",
      ),
    ),
  );
} else if (process.env["SKILLS_LINT_WORKTREE"] === "1") {
  const missing = await copyWorktreeInputs(REPO_ROOT, tmp);
  if (missing !== undefined) {
    process.stderr.write(`lint-skills-floor: missing ${missing}\n`);
    await rm(tmp, { recursive: true, force: true });
    process.exit(2);
  }
} else {
  // J1 migration fallback; TODO(J1): remove after jj consumer rollout. Standalone mise tasks set
  // SKILLS_LINT_WORKTREE; commit hooks provide PRECOMMIT_VCS and use the selected J1 candidate.
  const exported = await run(
    ["git", "checkout-index", "-z", "--stdin", "--prefix=" + tmp + "/"],
    listed?.stdout,
  );
  if (exported.exitCode !== 0) {
    process.stderr.write(
      "lint-skills-floor: Git-index export failed: " +
        exported.stderr.toString().trim() +
        "\n",
    );
    await rm(tmp, { recursive: true, force: true });
    process.exit(2);
  }
}
const candidateDeclaration = await readDeclaration(tmp);
const declaration =
  candidateDeclaration.isOk() || context !== undefined
    ? candidateDeclaration
    : await readDeclaration(REPO_ROOT);
if (declaration.isErr()) {
  process.stderr.write(`lint-skills-floor: ${declaration.error.message}\n`);
  await rm(tmp, { recursive: true, force: true });
  process.exit(2);
}
const thirdPartyCopies = thirdPartySkillFiles(
  await skillFiles(join(tmp, "agents/skills")),
  declaration.value,
);
if (thirdPartyCopies.length > 0) {
  for (const { path, skill } of thirdPartyCopies)
    process.stderr.write(
      `lint-skills-floor: third-party skill "${skill}" reappeared: ${path}\n`,
    );
  await rm(tmp, { recursive: true, force: true });
  process.exit(1);
}
const dirs = [
  ...(await Array.fromAsync(
    new Bun.Glob("*/").scan({
      cwd: join(tmp, "agents/skills"),
      onlyFiles: false,
    }),
  )),
].map((d) => join(tmp, "agents/skills", d));
const child = Bun.spawn(
  [
    "bun",
    join(REPO_ROOT, "tools/skill-check/src/skill-check.ts"),
    "--quiet",
    "--budget",
    join(tmp, BUDGET),
    ...dirs,
  ],
  { stdout: "inherit", stderr: "inherit", timeout: 300_000 },
);
const checkExit = await child.exited;
await rm(tmp, { recursive: true, force: true });
process.exit(checkExit);
