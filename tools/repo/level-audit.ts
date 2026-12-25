// `mise run preset:audit`: every TypeScript repository of this machine as the reference in turn. It names each rule one of them has and the
// shared level neither has nor declines, and each repository it could not compare. Exit 1 when a rule is open. Read only.
import { mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ending } from "@dotfiles/shared/src/program.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

const LEVEL = join(REPO_ROOT, "standard-presets/typescript");
const SOURCES = "{src,tools,scripts,launcher,packages}/**/*.ts";
const Answer = jsonOf(
  z.object({ reference: z.number(), unaccounted: z.array(z.string()) }),
);

/** A program of the repository, not a test: the first by name, so that two runs ask about the same file. */
async function sourceOf(repository: string): Promise<string | undefined> {
  const files = await Array.fromAsync(
    new Bun.Glob(SOURCES).scan({ cwd: repository }),
  );
  return files
    .filter((file) => !/node_modules|tests?\/|\.test\.|\.d\.ts$/u.test(file))
    .toSorted((a, b) => a.localeCompare(b))[0];
}

const workspace = join(homedir(), "Workspace");
const names = await readdir(workspace).catch((): string[] => []);
const repositories = [REPO_ROOT, ...names.map((name) => join(workspace, name))];
const scratch = await mkdtemp(join(tmpdir(), "level-audit-"));
await using _scratch = {
  [Symbol.asyncDispose]: () => rm(scratch, { recursive: true, force: true }),
};
// A repository that has nothing but the shared level.
await symlink(await realpath(LEVEL), join(scratch, ".oxlint"));
await symlink(join(REPO_ROOT, "node_modules"), join(scratch, "node_modules"));
await Bun.write(
  join(scratch, ".oxlintrc.json"),
  '{ "extends": ["./.oxlint/house.oxlintrc.json"] }\n',
);
await Bun.write(join(scratch, "src/a.ts"), "export const a = 1;\n");

const audits = await Promise.all(
  repositories.map(async (repository) => {
    if (!(await Bun.file(join(repository, ".oxlintrc.json")).exists()))
      return { lines: [], open: false };
    const source = await sourceOf(repository);
    if (source === undefined)
      return {
        lines: [`${repository}: not compared: no program to ask about`],
        open: false,
      };
    const asked = await ending(
      [
        process.execPath,
        join(
          REPO_ROOT,
          "agents/skills/configuring-typescript-projects/scripts/lint-level.ts",
        ),
        "--unaccounted",
        join(LEVEL, "house.oxlintrc.json"),
        join(repository, source),
        join(scratch, "src/a.ts"),
      ],
      { cwd: REPO_ROOT, timeoutMs: 60_000 },
    );
    const answer = Answer.safeParse(asked.stdout);
    if (!answer.success)
      return {
        lines: [
          `${repository}: not compared: ${/^.*(?:Error|Failed|Cannot).*$/mu.exec(asked.stderr)?.[0] ?? asked.stderr.slice(0, 200)}`,
        ],
        open: false,
      };
    const { reference, unaccounted } = answer.data;
    return {
      lines: [
        `${repository}: ${reference} rules, ${unaccounted.length} open`,
        ...unaccounted.map((rule) => `  ${rule}`),
      ],
      open: unaccounted.length > 0,
    };
  }),
);
for (const line of audits.flatMap(({ lines }) => lines))
  process.stdout.write(`${line}\n`);
process.exitCode = audits.some(({ open }) => open) ? 1 : 0;
