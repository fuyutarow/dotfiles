// `push:release`: turns pending tool changesets into versions and changelogs in the tree that leaves, and prints the title of
// the commit that will hold them. Consumer: `mise run push`. Exit: 0 done, or nothing pending; 1 refused.
import { applyToolChangesets } from "#root/land-changesets.ts";
import { lintToolChangesets } from "#root/lint-tool-changesets.ts";

const root = process.cwd();
const problems = await lintToolChangesets(root);
const refuse = (text: string): void => {
  process.stderr.write(`${text}\n`);
  process.exitCode = 1;
};
if (problems === undefined) refuse("cannot compare the tools with alpha");
else if (problems.length > 0) refuse(problems.join("\n"));
else {
  const applied = await applyToolChangesets(root);
  if (applied.isErr()) refuse(applied.error.message);
  else if (applied.value.releases.length > 0)
    process.stdout.write(
      `Release ${applied.value.releases.map(({ tool, version }) => `${tool} ${version}`).join(", ")}\n`,
    );
}
