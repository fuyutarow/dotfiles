#!/usr/bin/env bun
// For a `test` task: bun suite.ts [arguments of bun test]. Slowest files start first; under check a failed file runs once
// more, alone, at the end, and what passed only then is named in the record (publish.ts check).
import { appendFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
const MOST_FILES = 10; // more failed files than this is no load on the machine
// A workspace of jj names its repository in the file .jj/repo, so that all its checkouts share the timings.
const jj = join(process.cwd(), ".jj");
const pointer = Bun.file(join(jj, "repo"));
const repository = (await pointer.exists())
  ? dirname(dirname(resolve(jj, await pointer.text())))
  : process.cwd();
const state = process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local/state");
const timings = join(
  state,
  "publishing/timings",
  `${basename(repository)}.json`,
);
if (!(await Bun.file(timings).exists()))
  await Bun.write(timings, '{"version":1,"files":{}}');
// A check or a suite that a test starts answers for itself.
const { CHECK_REPORT: record, ...env } = process.env;
// The exit code of bun test; 128 when a signal ended it and it has none.
const run = (args: string[]): number => {
  const child = Bun.spawnSync([process.execPath, "test", ...args], {
    env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return child.exitCode ?? 128;
};
const given = process.argv.slice(2);
const report = join(tmpdir(), `suite-${crypto.randomUUID()}.xml`);
// More workers than cores made the suite slower and added failures (Mac, 2027-01-02: 10 workers 259 s, 20 workers 295 s).
const own = ["--parallel", `--timings=${timings}`, "--update-timings"];
const first = run([
  ...own,
  "--reporter=junit",
  `--reporter-outfile=${report}`,
  ...given,
]);
const xml = await Bun.file(report)
  .text()
  .catch(() => "");
if (xml !== "") await Bun.file(report).delete();
process.exitCode = first;
const failed = [
  ...xml.matchAll(/<testcase ([^>]*?)(?<!\/)>\s*<failure\b/gu),
].map(([, attributes = ""]) => attributes);
const files = [
  ...new Set(
    failed.flatMap(
      (attributes) => /\bfile="([^"]+)"/u.exec(attributes)?.[1] ?? [],
    ),
  ),
];
// A crashed worker is a fault even if its file passes alone; a report that is cut off may not name every failed file.
const whole =
  first < 128 &&
  xml.trimEnd().endsWith("</testsuites>") &&
  !xml.includes('name="(worker crashed)"');
if (
  first !== 0 &&
  record !== undefined &&
  whole &&
  files.length > 0 &&
  files.length <= MOST_FILES
) {
  process.stdout.write(`check: second try, alone: ${files.join(" ")}\n`);
  // Without the paths that were given, or they would run again too.
  const flags = given.filter((word) => !existsSync(word));
  // One file at a time. Without --parallel, Bun gives a preload's setDefaultTimeout to the first file only.
  process.exitCode = run([
    ...flags,
    "--parallel=1",
    ...files.map((file) => `./${file}`),
  ]);
  // In the form in which Bun reports a retry, which check reads.
  const retried = failed.map(
    (attributes) => `<testcase ${attributes}><flakyFailure />\n`,
  );
  if (process.exitCode === 0) appendFileSync(record, retried.join(""));
}
