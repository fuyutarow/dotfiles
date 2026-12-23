#!/usr/bin/env bun
// Compares the lint rules two repositories really enable, as `bun lint --print-config` reports them.
// Not an oxlint rule: it reads two repositories at once. Needs Bun >= 1.5.0. Writes nothing.
// stdout is one JSON object. Exit 0: no rule is missing; 1: some are; 2: a config could not be read.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cli } from "cleye";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

class ConfigUnreadable extends TaggedError("ConfigUnreadable")<{
  file: string;
  message: string;
}> {}

const Severity = z.union([z.string(), z.number()]);
const PrintedConfig = z.object({
  rules: z.record(
    z.string(),
    z.union([Severity, z.tuple([Severity]).rest(z.unknown())]),
  ),
});

const OFF = new Set<string | number>(["off", "allow", 0]);

/** One name per rule: the same rule is printed with or without its plugin's alias. */
export const canonicalName = (rule: string): string =>
  rule.replace(/^(?:@typescript-eslint|typescript|eslint)\//u, "");

export const enabledRules = (
  rules: z.output<typeof PrintedConfig>["rules"],
): Set<string> =>
  new Set(
    Object.entries(rules)
      .filter(([, level]) => !OFF.has(Array.isArray(level) ? level[0] : level))
      .map(([rule]) => canonicalName(rule)),
  );

const configRoot = (file: string): string => {
  let directory = dirname(file);
  while (
    !existsSync(join(directory, "bunfig.toml")) &&
    dirname(directory) !== directory
  )
    directory = dirname(directory);
  return directory;
};

async function readRules(
  path: string,
): Promise<Result<Set<string>, ConfigUnreadable>> {
  const file = resolve(path);
  if (!existsSync(file))
    return Result.err(
      new ConfigUnreadable({ file, message: "the file does not exist" }),
    );
  const child = Bun.spawn([process.execPath, "lint", "--print-config", file], {
    cwd: configRoot(file),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const config = jsonOf(PrintedConfig).safeParse(stdout);
  if (exitCode !== 0 || !config.success)
    return Result.err(
      new ConfigUnreadable({
        file,
        message: `bun ${Bun.version} lint --print-config exited ${exitCode}: ${stderr.trim().slice(0, 500)}`,
      }),
    );
  return Result.ok(enabledRules(config.data.rules));
}

if (import.meta.main) {
  const argv = cli({
    name: "lint-level",
    parameters: ["<reference file>", "<file>"],
    strictFlags: true,
    help: {
      description:
        "List the lint rules enabled for a file of the reference repository and not for a file of another. Pick two files of the same kind (source with source, test with test). Options of a rule are not compared.",
    },
  });
  const [reference, target] = await Promise.all([
    readRules(argv._.referenceFile),
    readRules(argv._.file),
  ]);
  const both = Result.gen(function* () {
    const wanted = yield* reference;
    const present = yield* target;
    return Result.ok({ wanted, present });
  });
  if (both.isErr()) {
    process.stderr.write(`${both.error.file}: ${both.error.message}\n`);
    process.exitCode = 2;
  } else {
    const { wanted, present } = both.value;
    const missing = [...wanted.difference(present)].toSorted();
    const extra = [...present.difference(wanted)].toSorted();
    process.stdout.write(
      `${JSON.stringify({ reference: wanted.size, target: present.size, missing, extra, optionsCompared: false })}\n`,
    );
    process.exitCode = missing.length === 0 ? 0 : 1;
  }
}
