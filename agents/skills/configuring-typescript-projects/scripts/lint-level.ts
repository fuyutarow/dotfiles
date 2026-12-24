#!/usr/bin/env bun
// Compares what lint really refuses in a file of one repository with what it refuses in a file of another. Writes nothing.
// `bun lint --print-config` (Bun >= 1.5.0) reports the ready-made rules with their options. It leaves out the rules of
// jsPlugins and of bunfig.toml, so those are read from the configuration files themselves.
// stdout is one JSON object. Exit 0: the target refuses all that the reference does, with the same options; 1: a difference; 2: a
// configuration could not be read.
import { dirname, join, relative, resolve } from "node:path";
import { cli } from "cleye";
import { existsNow } from "@dotfiles/shared/src/files.ts";
import { ending } from "@dotfiles/shared/src/program.ts";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

class ConfigUnreadable extends TaggedError("ConfigUnreadable")<{
  file: string;
  message: string;
}> {}

const Severity = z.union([z.string(), z.number()]);
const Rules = z.record(
  z.string(),
  z.union([Severity, z.tuple([Severity]).rest(z.unknown())]),
);
type Rules = z.output<typeof Rules>;
const PrintedConfig = z.object({ rules: Rules });
const BunfigRules = z.object({
  lint: z.object({ rules: Rules.default({}) }).default({ rules: {} }),
});
const Plugin = z.union([
  z.string(),
  z.object({ name: z.string(), specifier: z.string() }),
]);
const ConfigFile = z.object({
  extends: z.array(z.string()).default([]),
  jsPlugins: z.array(Plugin).nullish(),
  rules: Rules.default({}),
  overrides: z
    .array(
      z.object({
        files: z.array(z.string()),
        excludeFiles: z.array(z.string()).default([]),
        jsPlugins: z.array(Plugin).nullish(),
        rules: Rules.default({}),
      }),
    )
    .default([]),
});

const OFF = new Set<string | number>(["off", "allow", 0]);

/** One name per rule: the same rule is printed with or without its plugin's alias. */
export const canonicalName = (rule: string): string =>
  rule.replace(/^(?:@typescript-eslint|typescript|eslint)\//u, "");
const baseName = (rule: string): string =>
  rule.slice(rule.lastIndexOf("/") + 1);

/** A value as text, without the order of its keys and without messages: two repositories may word one refusal differently. */
function canonicalValue(value: unknown): string {
  const list = z.array(z.unknown()).safeParse(value);
  if (list.success) return `[${list.data.map(canonicalValue).join(",")}]`;
  const record = z.record(z.string(), z.unknown()).safeParse(value);
  if (record.success)
    return `{${Object.entries(record.data)
      .filter(([key]) => key !== "message")
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, held]) => `${JSON.stringify(key)}:${canonicalValue(held)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

const ImportLists = z.object({
  paths: z.array(z.unknown()).default([]),
  patterns: z.array(z.unknown()).default([]),
});
/** The single refusals of a no-restricted-* rule: each is one prohibition, whichever plugin's copy of the rule holds it. */
function refusals(name: string, options: readonly unknown[]): string[] {
  return options
    .flat()
    .flatMap((option) => {
      const lists = ImportLists.strict().safeParse(option);
      return name === "no-restricted-imports" && lists.success
        ? lists.data.paths.concat(lists.data.patterns)
        : [option];
    })
    .map((option) => `${name} ${canonicalValue(option)}`);
}

export type Level = {
  /** Every enabled rule and its options; an own rule goes by its name without the plugin's, which each repository chooses. */
  rules: Map<string, string>;
  own: Set<string>;
  refusals: Set<string>;
};

/** Reads one rule into the level; one that is off, or whose setting is no severity, adds nothing. */
function enable(
  level: Level,
  rule: string,
  setting: Rules[string],
  isOwn: boolean,
): void {
  const [first, ...options] = [setting].flat();
  const severity = Severity.safeParse(first);
  if (!severity.success || OFF.has(severity.data)) return;
  const base = baseName(rule);
  if (base.startsWith("no-restricted-")) {
    for (const refusal of refusals(base, options)) level.refusals.add(refusal);
    return;
  }
  const name = isOwn ? base : canonicalName(rule);
  level.rules.set(name, canonicalValue(options.flat()));
  if (isOwn) level.own.add(name);
}

/** The level that several sets of rules make together: a rule counts when one of them enables it. */
export function levelOf(
  parts: readonly Rules[],
  plugins: readonly string[],
): Level {
  const level: Level = {
    rules: new Map(),
    own: new Set(),
    refusals: new Set(),
  };
  for (const [rule, setting] of parts.flatMap((part) => Object.entries(part)))
    enable(
      level,
      rule,
      setting,
      plugins.some((plugin) => rule.startsWith(`${plugin}/`)),
    );
  return level;
}

export type Difference = {
  missing: string[];
  missingOwn: string[];
  missingRefusals: string[];
  otherOptions: { rule: string; reference: string; target: string }[];
};

export function difference(wanted: Level, present: Level): Difference {
  const missing = [...wanted.rules.keys()]
    .filter((rule) => !present.rules.has(rule))
    .toSorted();
  return {
    missing: missing.filter((rule) => !wanted.own.has(rule)),
    missingOwn: missing.filter((rule) => wanted.own.has(rule)),
    missingRefusals: [
      ...wanted.refusals.difference(present.refusals),
    ].toSorted(),
    otherOptions: [...wanted.rules].flatMap(([rule, reference]) => {
      const target = present.rules.get(rule);
      return target === undefined || target === reference
        ? []
        : [{ rule, reference, target }];
    }),
  };
}

const above = (file: string, name: string): string | undefined => {
  for (let at = dirname(file); ; at = dirname(at)) {
    if (existsNow(join(at, name))) return join(at, name);
    if (dirname(at) === at) return undefined;
  }
};

const pluginName = (plugin: z.output<typeof Plugin>): string =>
  typeof plugin === "string"
    ? baseName(plugin).replace(/^(?:oxlint|eslint)-plugin-/u, "")
    : plugin.name;

const unreadable = (file: string, message: string) =>
  Result.err(new ConfigUnreadable({ file, message }));

type Written = { parts: Rules[]; plugins: string[] };

/** The parts of the configuration files that hold for one file, in the order in which oxlint applies them; every part without a file. */
async function written(
  config: string,
  file: string | undefined,
): Promise<Result<Written, ConfigUnreadable>> {
  const read = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      Bun.JSONC.parse(await Bun.file(config).text()),
    catch: (cause) =>
      new ConfigUnreadable({ file: config, message: errorMessage(cause) }),
  });
  if (read.isErr()) return Result.err(read.error);
  const parsed = ConfigFile.safeParse(read.value);
  if (!parsed.success) return unreadable(config, parsed.error.message);
  const all: Written = { parts: [], plugins: [] };
  for (const base of parsed.data.extends) {
    const inherited = await written(resolve(dirname(config), base), file);
    if (inherited.isErr()) return Result.err(inherited.error);
    all.parts.push(...inherited.value.parts);
    all.plugins.push(...inherited.value.plugins);
  }
  const matches = (globs: readonly string[]): boolean =>
    file === undefined ||
    globs.some((glob) =>
      new Bun.Glob(glob.includes("/") ? glob : `**/${glob}`).match(
        relative(dirname(config), file),
      ),
    );
  for (const part of [
    parsed.data,
    ...parsed.data.overrides.filter(
      (override) =>
        matches(override.files) &&
        (file === undefined || !matches(override.excludeFiles)),
    ),
  ]) {
    all.parts.push(part.rules);
    all.plugins.push(
      ...(part.jsPlugins ?? []).map((plugin) => pluginName(plugin)),
    );
  }
  return Result.ok(all);
}

const Declined = z.object({
  declined: z.array(
    z.strictObject({
      rules: z.array(z.string()).default([]),
      refusals: z.array(z.string()).default([]),
      reason: z.string().min(1),
    }),
  ),
});

/** What the shared file answers for: every rule and refusal it names, on or off, and those in declined.toml beside it, where `react/*` is every rule of a plugin. */
async function accountedFor(
  shared: string | undefined,
): Promise<Result<Set<string>, ConfigUnreadable>> {
  if (shared === undefined) return Result.ok(new Set());
  const config = await written(resolve(shared), undefined);
  if (config.isErr()) return Result.err(config.error);
  const list = join(dirname(resolve(shared)), "declined.toml");
  const text = existsNow(list) ? await Bun.file(list).text() : "declined = []";
  const declined = Declined.safeParse(Bun.TOML.parse(text));
  if (!declined.success) return unreadable(list, declined.error.message);
  const { parts, plugins } = config.value;
  return Result.ok(
    new Set([
      ...parts
        .flatMap((part) => Object.keys(part))
        .map((rule) =>
          plugins.some((plugin) => rule.startsWith(`${plugin}/`))
            ? baseName(rule)
            : canonicalName(rule),
        ),
      ...levelOf(parts, plugins).refusals,
      ...declined.data.declined.flatMap((one) =>
        one.rules.concat(one.refusals),
      ),
    ]),
  );
}

async function readLevel(
  path: string,
  everyPart: boolean,
): Promise<Result<Level, ConfigUnreadable>> {
  const file = resolve(path);
  if (!existsNow(file)) return unreadable(file, "the file does not exist");
  const bunfigFile = above(file, "bunfig.toml");
  const config = above(file, ".oxlintrc.json");
  const root = dirname(config ?? bunfigFile ?? file);
  const { stdout, stderr, code } = await ending(
    [process.execPath, "lint", "--print-config", file],
    { cwd: root, timeoutMs: 60_000 },
  );
  const printed = jsonOf(PrintedConfig).safeParse(stdout);
  if (code !== 0 || !printed.success)
    return unreadable(
      file,
      `bun ${Bun.version} lint --print-config exited ${code}: ${stderr.trim().slice(0, 500)}`,
    );
  const bunfig = BunfigRules.safeParse(
    bunfigFile === undefined
      ? {}
      : Bun.TOML.parse(await Bun.file(bunfigFile).text()),
  );
  if (!bunfig.success)
    return unreadable(
      bunfigFile ?? file,
      `[lint.rules] could not be read: ${bunfig.error.message}`,
    );
  const only = everyPart ? undefined : file;
  const files =
    config === undefined
      ? Result.ok({ parts: [], plugins: [] })
      : await written(config, only);
  if (files.isErr()) return Result.err(files.error);
  const { parts, plugins } = files.value;
  // For one file a later part overrides an earlier one; for all files a rule counts where any part enables it.
  const own = Object.fromEntries(
    parts
      .flatMap((part) => Object.entries(part))
      .filter(([rule]) =>
        plugins.some((plugin) => rule.startsWith(`${plugin}/`)),
      ),
  );
  return Result.ok(
    levelOf(
      [
        ...(everyPart ? parts : [own]),
        { ...printed.data.rules, ...bunfig.data.lint.rules },
      ],
      plugins,
    ),
  );
}

if (import.meta.main) {
  const argv = cli({
    name: "lint-level",
    parameters: ["<reference file>", "<file>"],
    strictFlags: true,
    flags: {
      unaccounted: {
        type: String,
        description:
          "A shared rules file. Takes the reference with all its overrides, and lists as unaccounted what the shared file neither has nor declines, there or in declined.toml beside it. Exit 0 when there is none",
      },
    },
    help: {
      description:
        "List what lint refuses in a file of the reference repository and not in a file of another: ready-made rules, own rules (by name), the single entries of no-restricted-*, and options that differ. Pick two files of the same kind (source with source, test with test). Two own rules of one name count as the same; whether they judge alike is not checked.",
    },
  });
  const { unaccounted } = argv.flags;
  const [reference, target, answered] = await Promise.all([
    readLevel(argv._.referenceFile, unaccounted !== undefined),
    readLevel(argv._.file, false),
    accountedFor(unaccounted),
  ]);
  const all = Result.gen(function* () {
    const wanted = yield* reference;
    const present = yield* target;
    const accounted = yield* answered;
    return Result.ok({ wanted, present, accounted });
  });
  if (all.isErr()) {
    process.stderr.write(`${all.error.file}: ${all.error.message}\n`);
    process.exitCode = 2;
  } else {
    const { wanted, present, accounted } = all.value;
    const lacks = difference(wanted, present);
    const more = difference(present, wanted);
    const open = [
      ...lacks.missing,
      ...lacks.missingOwn,
      ...lacks.missingRefusals,
      ...lacks.otherOptions.map(({ rule }) => rule),
    ].filter(
      (name) =>
        !accounted.has(name) &&
        !accounted.has(`${name.split("/", 1).join("")}/*`),
    );
    process.stdout.write(
      `${JSON.stringify({ reference: wanted.rules.size, target: present.rules.size, ...lacks, extra: [...more.missing, ...more.missingOwn], extraRefusals: more.missingRefusals, ...(unaccounted === undefined ? {} : { unaccounted: open }) })}\n`,
    );
    process.exitCode = open.length === 0 ? 0 : 1;
  }
}
