// `mise run lint:ts-no-disable`: no tracked TypeScript turns a lint rule off in a comment. A difference is written in the
// configuration, with its reason. Exit: 0 none; 1 found; 2 the files cannot be listed.
import { join } from "node:path";
import { trackedFiles } from "#root/tracked-files.ts";

const root = process.cwd();
const listed = await trackedFiles({
  pathspecs: ["**/*.ts", "**/*.tsx"],
  expectNonEmpty: true,
  root,
});
if (listed.isErr()) {
  process.stderr.write(`lint:ts-no-disable: ${listed.error.message}\n`);
  process.exitCode = 2;
} else {
  const found = await Promise.all(
    listed.value.map(async (path) => {
      const file = Bun.file(join(root, path));
      if (!(await file.exists())) return [];
      return (await file.text())
        .split(/\r?\n/u)
        .flatMap((line, index) =>
          /(oxlint|eslint)-disable/u.test(line) ? [`${path}:${index + 1}`] : [],
        );
    }),
  );
  const lines = found.flat();
  if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
  process.exitCode = lines.length === 0 ? 0 : 1;
}
