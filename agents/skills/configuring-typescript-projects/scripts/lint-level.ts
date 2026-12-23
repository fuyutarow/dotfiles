#!/usr/bin/env bun
// Compares the lint rules two repositories really enable, as `bun lint --print-config` reports them.
// Not an oxlint rule: it reads two repositories at once. Needs Bun >= 1.5.0. Writes nothing.
// Bun 1.5.0 leaves the rules of jsPlugins out of that report, so they are named as not compared.
// It also leaves out the rules of bunfig.toml when an .oxlintrc.json exists; this script adds them.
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
  jsPlugins: z
    .array(z.union([z.string(), z.object({ name: z.string() })]))
    .default([]),
  rules: z.record(
    z.string(),
    z.union([Severity, z.tuple([Severity]).rest(z.unknown())]),
  ),
});

const BunfigRules = z.object({
  lint: z
    .object({ rules: PrintedConfig.shape.rules.default({}) })
    .default({ rules: {} }),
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

type Level = { rules: Set<string>; ownPlugins: string[] };

async function readRules(
  path: string,
): Promise<Result<Level, ConfigUnreadable>> {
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
  const bunfigFile = join(configRoot(file), "bunfig.toml");
  const bunfig = BunfigRules.safeParse(
    existsSync(bunfigFile)
      ? Bun.TOML.parse(await Bun.file(bunfigFile).text())
      : {},
  );
  if (!bunfig.success)
    return Result.err(
      new ConfigUnreadable({
        file: bunfigFile,
        message: `[lint.rules] could not be read: ${bunfig.error.message}`,
      }),
    );
  return Result.ok({
    rules: enabledRules({ ...config.data.rules, ...bunfig.data.lint.rules }),
    ownPlugins: config.data.jsPlugins.map((plugin) =>
      typeof plugin === "string" ? plugin : plugin.name,
    ),
  });
}

if (import.meta.main) {
  const argv = cli({
    name: "lint-level",
    parameters: ["<reference file>", "<file>"],
    strictFlags: true,
    help: {
      description:
        "List the lint rules enabled for a file of the reference repository and not for a file of another. Pick two files of the same kind (source with source, test with test). Options of a rule, and the rules of jsPlugins, are not compared.",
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
    const missing = [...wanted.rules.difference(present.rules)].toSorted();
    const extra = [...present.rules.difference(wanted.rules)].toSorted();
    process.stdout.write(
      `${JSON.stringify({ reference: wanted.rules.size, target: present.rules.size, missing, extra, notCompared: { options: true, referencePlugins: wanted.ownPlugins, targetPlugins: present.ownPlugins } })}\n`,
    );
    process.exitCode = missing.length === 0 ? 0 : 1;
  }
}
