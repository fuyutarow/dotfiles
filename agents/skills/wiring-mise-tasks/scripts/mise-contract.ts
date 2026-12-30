#!/usr/bin/env bun
import { ending } from "@dotfiles/shared/src/program.ts";
import { exists } from "@dotfiles/shared/src/files.ts";
// Bundled into the copy that skills:sync installs, where no mise.toml of dotfiles lies beside it.
import houseToml from "@dotfiles/mise.toml" with { type: "toml" };
import { readFile, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { cli } from "cleye";
import { jsonText, z } from "@dotfiles/hooks/zod.ts";

// Cleye handles unknown options after parsing their raw spelling.

const hard = ["fmt", "f", "fmt:check", "lint", "test", "up", "check"];
const soft = ["setup", "i", "l", "t", "u", "c"];
// A colocated jj repo (a `.jj/` beside `.git/`) runs NO git hooks, so its commit gate and its
// post-merge step exist only as these two verbs (wiring-repositories JJ-1). Hard there; not
// checked in a git-only repo.
const jj = ["commit", "pull", "push"];
const unknownArrayOrEmpty = z.unknown().transform((value) => {
  const parsed = z.array(z.unknown()).safeParse(value);
  return parsed.success ? parsed.data : [];
});

type Task = Readonly<{
  name: string;
  aliases: string[];
  source: string;
  /** The tasks it runs, whether `depends` or a `{ tasks = [...] }` step of `run` names them. */
  depends: unknown[];
}>;

const TaskEntrySchema = z.object({
  name: z.string(),
  source: z.string(),
  aliases: unknownArrayOrEmpty,
  depends: unknownArrayOrEmpty,
  run: unknownArrayOrEmpty,
});
const TasksStep = z.object({ tasks: z.array(z.unknown()) });

function tasks(value: unknown): Task[] {
  const entries = z.array(z.unknown()).safeParse(value);
  if (!entries.success) return [];
  return entries.data.flatMap((entry) => {
    const parsed = TaskEntrySchema.safeParse(entry);
    if (!parsed.success) return [];
    return [
      {
        name: parsed.data.name,
        source: parsed.data.source,
        aliases: parsed.data.aliases.flatMap((alias) =>
          typeof alias === "string" ? [alias] : [],
        ),
        depends: [
          ...parsed.data.depends,
          ...parsed.data.run.flatMap(
            (step) => TasksStep.safeParse(step).data?.tasks ?? [],
          ),
        ],
      },
    ];
  });
}

async function miseTasks(
  root: string,
): Promise<{ tasks: Task[]; error?: string }> {
  const { stdout, stderr, code } = await ending(
    ["mise", "tasks", "ls", "--json", "--hidden"],
    { cwd: root, timeoutMs: 60_000 },
  );
  if (code !== 0) return { tasks: [], error: stderr };
  const decoded = jsonText.safeParse(stdout);
  if (!decoded.success) {
    return { tasks: [], error: "mise returned invalid JSON" };
  }
  return { tasks: tasks(decoded.data) };
}

function topLevelToml(source: string): string[] {
  const lines: string[] = [];
  let inBlock = false;
  for (const line of source.split("\n")) {
    const delimiters = (line.match(/'''|"""/gu) ?? []).length;
    if (inBlock) {
      inBlock = delimiters % 2 !== 1;
      continue;
    }
    if (delimiters % 2 === 1) {
      inBlock = true;
      continue;
    }
    lines.push(line);
  }
  return lines;
}

function waivers(lines: string[]): {
  active: Set<string>;
  reasonless: string[];
} {
  const active = new Set<string>();
  const reasonless: string[] = [];
  for (const line of lines) {
    const full = line.match(
      /^\s*#\s*mise-contract:\s*waive\s+(\S+)\s+--\s+.+$/u,
    )?.[1];
    if (full !== undefined) {
      active.add(full);
      continue;
    }
    const incomplete = line.match(
      /^\s*#\s*mise-contract:\s*waive\s+(\S+)/u,
    )?.[1];
    if (incomplete !== undefined) reasonless.push(incomplete);
  }
  const verbAliases: ReadonlyArray<readonly [string, string]> = [
    ["setup", "i"],
    ["fmt", "f"],
    ["lint", "l"],
    ["test", "t"],
    ["up", "u"],
    ["check", "c"],
  ];
  for (const [verb, alias] of verbAliases) {
    if (active.has(verb)) active.add(alias);
  }
  return { active, reasonless };
}

function dependencyName(value: unknown): string | undefined {
  if (Array.isArray(value))
    return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" ? value.split(" ")[0] : undefined;
}

// --- C-A RUNTIME-DECLARED / C-B BODY-IS-DECLARATION (added 2026-07-25) -----------------
// Both come from one measured failure. `[tools]` pinning had been routed OUT of this skill
// as "model-native"; the consequence, censused across three repos on 2026-07-25, was that
// EVERY one of them invoked a runtime from a task body while declaring none of it — dotfiles
// and beateater had no [tools] section at all, consumer repository declared julia only. `mise run` then
// depends on whatever the machine happens to have, which is the exact opposite of what mise
// is for. The task graph's soundness is NOT separable from the runtime declaration: a body
// that says `bun x` is only correct if [tools] says bun.
//
// C-B is the same lesson one level down. cc:install-mcp was a ~40-line shell body that
// looped over jq output; it silently failed to prune anything, and no test existed because
// no test CAN exist for a body embedded in TOML. Bodies declare; logic lives in a script
// file where it can be imported and tested (writing-bun-scripts NO-NEW-BASH owns the rule,
// this is its mise boundary).

const BODY_MAX_LINES = 10;

// Runtime binaries whose presence a task body assumes. Key = binary in command position,
// value = the [tools] key that would declare it.
const RUNTIMES: Array<[RegExp, string]> = [
  [/(^|[|;&(]|&&|\|\|)\s*bunx?\b/mu, "bun"],
  [/(^|[|;&(]|&&|\|\|)\s*deno\b/mu, "deno"],
  [/(^|[|;&(]|&&|\|\|)\s*(node|npx)\b/mu, "node"],
  [/(^|[|;&(]|&&|\|\|)\s*(uv|uvx)\b/mu, "uv"],
  [/(^|[|;&(]|&&|\|\|)\s*julia\b/mu, "julia"],
  [/(^|[|;&(]|&&|\|\|)\s*(cargo|rustc)\b/mu, "rust"],
  [/(^|[|;&(])\s*(python[23]?|pip[23]?)\b/mu, "python"],
  [/(^|[|;&(])\s*go\b/mu, "go"],
  [/(^|[|;&(])\s*(ruby|gem|bundle)\b/mu, "ruby"],
  [/(^|[|;&(])\s*(java|javac)\b/mu, "java"],
  [/(^|[|;&(])\s*(elixir|mix)\b/mu, "elixir"],
  [/(^|[|;&(])\s*dotnet\b/mu, "dotnet"],
  [/(^|[|;&(])\s*php\b/mu, "php"],
  [/(^|[|;&(])\s*perl\b/mu, "perl"],
  [/(^|[|;&(])\s*lua\b/mu, "lua"],
  [/(^|[|;&(])\s*zig\b/mu, "zig"],
  [/(^|[|;&(])\s*Rscript\b/mu, "R"],
];

const recordSchema = z.record(z.string(), z.unknown());
const runSchema = z
  .object({ run: z.union([z.string(), z.array(z.string())]).optional() })
  .loose();

function taskBodies(
  source: string,
  split = false,
): Array<{ name: string; body: string }> {
  const config = recordSchema.safeParse(Bun.TOML.parse(source));
  if (!config.success) return [];
  const entries = recordSchema.safeParse(
    split ? config.data : (config.data["tasks"] ?? {}),
  );
  if (!entries.success) return [];
  return Object.entries(entries.data).flatMap(([name, value]) => {
    const task = runSchema.safeParse(
      typeof value === "string" ? { run: value } : value,
    );
    return task.success
      ? [task.data.run ?? []].flat().map((body) => ({ name, body }))
      : [];
  });
}

/**
 * A body reduced to text that could actually RUN a command.
 *
 * Comments go, and so do `echo`/`printf` arguments. Measured 2026-08-30: a body whose only
 * mention of `uv` was inside `echo "... (uv tool install cocoindex-code)"` was reported as
 * invoking uv. The FAIL was then written into that repo's config as deliberate debt —
 * **a false positive institutionalised as intentional non-compliance.**
 *
 * Only echo/printf are stripped, not every quoted span. `sh -c "uv ..."` really does invoke uv,
 * and blanket quote-stripping would hide it. This is the mention-vs-action cut, drawn where the
 * mention actually lives.
 */
function commandText(body: string): string {
  return body
    .split("\n")
    .map((l) => l.replace(/(^|\s)#.*$/u, "$1"))
    .join("\n")
    .replaceAll(/\b(?:echo|printf)\b[^\n;]*/gu, " ");
}

/** What was handed out as copies until 2026-12-30, and the link to the shared level: where they lie is no choice of the repository. */
const SHARED_COPIES = new Set([".publishing", ".oxlint", ".preset"]);
/** Until this day a script outside tools/ is only reported. */
const PLACE_REFUSED_FROM = "2027-01-07";

/** The repository's own scripts that task bodies run, outside tools/, by top folder ("." for the root). */
async function misplacedScripts(
  root: string,
  bodies: readonly { body: string }[],
): Promise<Map<string, string[]>> {
  const named = new Set(
    bodies.flatMap(({ body }) =>
      [
        ...commandText(body)
          .replaceAll(
            /\$\{?(?:MISE_PROJECT_ROOT|MISE_CONFIG_ROOT)\}?\/|\{\{\s*config_root\s*\}\}\//gu,
            "",
          )
          .matchAll(
            /(?<![\w/.~$}*-])(?:\.\/)?([\w.@-]+(?:\/[\w.@-]+)*\.(?:[cm]?[jt]s|py|sh|zsh|jl))(?![\w/*])/gu,
          ),
      ].map((match) => match[1] ?? ""),
    ),
  );
  const outside = new Map<string, string[]>();
  for (const path of [...named].toSorted()) {
    const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : ".";
    if (top === "tools" || SHARED_COPIES.has(top)) continue;
    // A test is an argument of its runner, and a package is not of this repository.
    if (/(?:^|\/)(?:tests?|node_modules)\/|\.(?:test|spec|e2e)\./u.test(path))
      continue;
    if (!(await exists(join(root, path)))) continue;
    outside.set(top, [...(outside.get(top) ?? []), path]);
  }
  return outside;
}

/** Reports each folder once; `waive place:<folder> -- <reason>` gives one reason for all of it. Returns the warnings. */
async function reportPlaces(
  root: string,
  bodies: readonly { body: string }[],
  waived: ReadonlySet<string>,
): Promise<number> {
  const outside = await misplacedScripts(root, bodies);
  let warnings = 0;
  for (const [top, paths] of outside) {
    if (waived.has(`place:${top}`)) {
      process.stdout.write(`WAIVE place:${top} (${paths.length} script(s))\n`);
      continue;
    }
    process.stdout.write(
      `WARN  place:${top} — ${paths.length} script(s) that tasks run lie outside tools/ (${paths.slice(0, 3).join(" ")}${paths.length > 3 ? " …" : ""}); refused from ${PLACE_REFUSED_FROM}: move them to tools/, or write in mise.toml '# mise-contract: waive place:${top} -- <reason>'\n`,
    );
    warnings += 1;
  }
  for (const token of waived) {
    if (
      !token.startsWith("place:") ||
      outside.has(token.slice("place:".length))
    )
      continue;
    process.stdout.write(
      `WARN  waiver '${token}' covers no script — remove it\n`,
    );
    warnings += 1;
  }
  return warnings;
}

/**
 * Shell control flow at command position, after comments and quoted spans are removed.
 *
 * Stripping first is not optional: a body that MENTIONS `if` inside an echo string is not
 * branching, and reading a mention as an action is the failure this house has recorded three
 * times against itself.
 *
 * `&&` and `||` are deliberately NOT tells. `cmd_a && cmd_b` is a fail-fast sequence, not logic,
 * and flagging it would fire on almost every benign body.
 */
function controlFlow(body: string): string[] {
  const code = body
    .split("\n")
    .map((l) => l.replace(/(^|\s)#.*$/u, "$1"))
    .join("\n")
    .replaceAll(/'[^'\n]*'|"[^"\n]*"/gu, " ");
  const at = "(?:^|[\\n;|&(]|\\bthen\\b|\\bdo\\b)\\s*";
  const tells: Array<[RegExp, string]> = [
    [new RegExp(`${at}if\\b`, "mu"), "if"],
    [new RegExp(`${at}for\\b`, "mu"), "for"],
    [new RegExp(`${at}while\\b`, "mu"), "while"],
    [new RegExp(`${at}until\\b`, "mu"), "until"],
    [new RegExp(`${at}case\\b`, "mu"), "case"],
    [new RegExp(`${at}\\[\\[?\\s`, "mu"), "a [ test"],
    [new RegExp(`${at}test\\s`, "mu"), "a test command"],
  ];
  return tells.filter(([re]) => re.test(code)).map(([, label]) => label);
}

function declaredTools(source: string): Set<string> {
  const m = source.match(/\[tools\]([\s\S]*?)(?=\n\[|$)/u);
  const out = new Set<string>();
  if (m === null) return out;
  for (const line of (m[1] ?? "").split("\n")) {
    const k = line.match(/^\s*(?:"([^"]+)"|([A-Za-z0-9_.-]+))\s*=/u);
    if (k !== null) out.add((k[1] ?? k[2] ?? "").toLowerCase());
  }
  return out;
}

// --- C-C HOUSE-PINNED (added 2026-10-05; owner decision revised 2026-10-17) ---------------
// Bun must equal the dotfiles mise.toml house value, now an exact patch pin raised deliberately.
// A repository that holds the copies of dotfiles declares no Bun: .config/mise/conf.d/publishing.toml does, and its push refuses a second.
// How precisely another tool is pinned is its owner's choice: the shared up raises "1.0.0" as well as "1.0" (tried 2026-12-25).
const HouseTools = z.object({ tools: z.object({ bun: z.string().min(1) }) });
function toolPins(source: string): Map<string, string> {
  const m = source.match(/\[tools\]([\s\S]*?)(?=\n\[|$)/u);
  const out = new Map<string, string>();
  for (const line of (m?.[1] ?? "").split("\n")) {
    const k = line.match(
      /^\s*(?:"([^"]+)"|([A-Za-z0-9_.-]+))\s*=\s*"([^"]*)"/u,
    );
    if (k !== null) out.set((k[1] ?? k[2] ?? "").toLowerCase(), k[3] ?? "");
  }
  return out;
}
function checkPins(source: string): number {
  let failures = 0;
  const read = HouseTools.safeParse(houseToml);
  if (!read.success) {
    process.stdout.write(
      `FAIL  pin: this mise-contract was built without the house bun pin: ${read.error.message}\n`,
    );
    return 1;
  }
  const house = read.data.tools.bun;
  for (const [tool, pin] of toolPins(source)) {
    if (tool === "bun" && pin !== house) {
      process.stdout.write(
        `FAIL  pin: bun = "${pin}" — the house pin is bun = "${house}"; edit mise.toml [tools] to bun = "${house}" (raise the house pin deliberately)\n`,
      );
      failures += 1;
    }
  }
  return failures;
}

// Returns [failures, warnings] and prints its own lines, matching this script's style.
function checkBodies(
  bodies: ReturnType<typeof taskBodies>,
  tools: Set<string>,
): [number, number] {
  let failures = 0;
  const warnings = 0;

  const needed = new Map<string, string[]>();
  for (const { name, body } of bodies) {
    const cmd = commandText(body);
    recordRuntimeUsers(cmd, name, needed);
    const lines = body.split("\n").filter((l) => l.trim() !== "").length;
    if (lines > BODY_MAX_LINES) {
      process.stdout.write(
        `FAIL  body: task '${name}' has ${lines} lines (max ${BODY_MAX_LINES}) — ` +
          `a TOML-embedded body cannot be imported or tested; move the logic to a ` +
          `script file and leave a one-line launcher\n`,
      );
      failures += 1;
    }
    // Length is the weaker half of C-B and always was: the rule reads "over 10 non-blank lines,
    // OR any branching/parsing logic". Only the count was ever enforced, so a 4-line body with a
    // shell test passed. Measured 2026-08-30: exactly such a body broke a sibling gate's parser.
    const flow = controlFlow(body);
    if (flow.length > 0 && lines <= BODY_MAX_LINES) {
      process.stdout.write(
        `FAIL  body: task '${name}' branches in TOML (${flow.join(", ")}) — ` +
          `length is not the rule, testability is; a body with control flow cannot be ` +
          `imported or tested. Move it to a script file and leave a one-line launcher\n`,
      );
      failures += 1;
    }
  }

  for (const [tool, users] of needed) {
    if (tools.has(tool)) {
      process.stdout.write(
        `OK    tools: ${tool} declared (used by ${users.length} task(s))\n`,
      );
    } else {
      process.stdout.write(
        `FAIL  tools: task(s) ${users.join(" ")} invoke '${tool}' but [tools] does not ` +
          `declare it — mise run then depends on whatever the machine happens to have\n`,
      );
      failures += 1;
    }
  }
  return [failures, warnings];
}

function recordRuntimeUsers(
  command: string,
  taskName: string,
  needed: Map<string, string[]>,
): void {
  for (const [pattern, tool] of RUNTIMES) {
    if (!pattern.test(command)) continue;
    const users = needed.get(tool);
    if (users === undefined) needed.set(tool, [taskName]);
    else users.push(taskName);
  }
}

function reportJjTokens(
  tokens: string[],
  resolved: Set<string>,
  activeWaivers: Set<string>,
): number {
  let failures = 0;
  for (const token of tokens) {
    if (resolved.has(token)) {
      process.stdout.write(`OK    ${token} (jj repo)\n`);
      continue;
    }
    if (activeWaivers.has(token)) {
      process.stdout.write(`WAIVE ${token} (mise.toml waiver)\n`);
      continue;
    }
    process.stdout.write(
      `FAIL  ${token} — unresolved in a jj repo; name the shared tasks: standard-presets/README.md in dotfiles\n`,
    );
    failures += 1;
  }
  return failures;
}

const toolConfigSchema = z.object({
  tools: z
    .record(
      z.string(),
      z.union([z.string(), z.object({ version: z.string() }).loose()]),
    )
    .default({}),
  task_config: z
    .object({ includes: z.array(z.string()).default([]) })
    .default({ includes: [] }),
  tasks: z.record(z.string(), z.unknown()).default({}),
});
async function matchingFiles(root: string, pattern: string): Promise<string[]> {
  const glob = new Bun.Glob(pattern);
  const files: string[] = [];
  for await (const file of glob.scan({
    cwd: root,
    absolute: true,
    onlyFiles: true,
    followSymlinks: false,
  })) {
    const rel = relative(root, file);
    if (
      !rel
        .split("/")
        .some((part) =>
          ["node_modules", ".git", ".jj", ".state"].includes(part),
        )
    )
      files.push(file);
  }
  return files.toSorted();
}
async function includedFiles(root: string, include: string): Promise<string[]> {
  const exact = resolve(root, include);
  if (include.endsWith(".toml") && (await exists(exact))) return [exact];
  return matchingFiles(
    root,
    include.includes("*") ? include : `${include}/**/*.toml`,
  );
}
/** The included paths of this repository that are not there: mise says nothing and leaves their tasks out. */
async function missingIncludes(
  root: string,
  includes: readonly string[],
): Promise<string[]> {
  // A remote include, a template and a pattern name no one path below the root.
  const local = includes.filter(
    (include) => !/^~|^\w+::|:\/\/|\{\{|\*/u.test(include),
  );
  const present = await Promise.all(
    local.map((include) => exists(resolve(root, include))),
  );
  return local.filter((_, index) => present[index] !== true);
}

const Joinable = z.object({
  run: z.union([z.string(), z.array(z.unknown())]).default([]),
  file: z.string().optional(),
});

/** Tasks of mise.toml without a run that an included file defines too: mise joins the two instead of replacing one. */
async function joinedTasks(
  source: string,
  included: readonly string[],
): Promise<{ name: string; file: string }[]> {
  const own = recordSchema.safeParse(
    recordSchema.safeParse(Bun.TOML.parse(source)).data?.["tasks"],
  );
  const open = new Set(
    Object.entries(own.data ?? {}).flatMap(([name, value]) => {
      const task = Joinable.safeParse(value);
      return task.success &&
        task.data.run.length === 0 &&
        task.data.file === undefined
        ? [name]
        : [];
    }),
  );
  // Joined, fmt formats what the copy and the repository name; a command of the publisher would run beside other parts, and depends joined
  // to push:check or check:parts start before the setup in their run.
  const commands = new Set(
    [...open].filter((name) =>
      /^(?:commit|pull|push|check|push:check|check:parts)$/u.test(name),
    ),
  );
  const defined = await Promise.all(
    included.map(async (file) => ({
      file,
      names: Object.entries(
        recordSchema.safeParse(Bun.TOML.parse(await Bun.file(file).text()))
          .data ?? {},
      ).flatMap(([name, value]) =>
        Joinable.safeParse(value).data?.run.length === 0 ? [] : [name],
      ),
    })),
  );
  return defined.flatMap(({ file, names }) =>
    names.filter((name) => commands.has(name)).map((name) => ({ name, file })),
  );
}

/** Where mise keeps the tasks of dotfiles that a repository names by a commit: they count as the repository's, like a copy. */
const SHARED_TASKS = /\/remote-git-tasks-cache\/[^/]+\/standard-presets\//u;

async function taskSources(
  root: string,
  includes: string[],
  shared: string[],
): Promise<string[]> {
  const files = new Set([
    ...(await matchingFiles(root, "mise/tasks/**/*.toml")),
    ...shared,
  ]);
  for (const include of includes) {
    for (const file of await includedFiles(root, include)) files.add(file);
  }
  return [...files].toSorted();
}

async function check(
  rootInput: string,
): Promise<{ failures: number; environmentFailure: boolean }> {
  // Real path: mise reports each task's source by its real path, so a root reached through a
  // symlink (macOS /var -> /private/var, a linked checkout) otherwise matches none of its own
  // tasks and reads as "contract not adopted".
  // Messages keep the path the caller gave; only the source match uses the real path.
  const root = resolve(rootInput);
  if (!(await exists(root))) {
    process.stdout.write(`ENV cannot cd to ${rootInput}\n`);
    return { failures: 0, environmentFailure: true };
  }
  const realRoot = await realpath(root);
  const listed = await miseTasks(root);
  if (listed.error !== undefined) {
    process.stdout.write(
      `ENV mise tasks ls failed in ${root}: ${listed.error}\n`,
    );
    if (listed.error.includes("not trusted"))
      process.stdout.write(
        `ENV   hint: run \`mise trust ${root}/mise.toml\` ([env] blocks need trust before mise lists tasks)\n`,
      );
    return { failures: 0, environmentFailure: true };
  }
  const local = listed["tasks"].filter(
    (task) =>
      task.source.startsWith(`${realRoot}/`) ||
      task.source.startsWith(`${root}/`) ||
      SHARED_TASKS.test(task.source),
  );
  const byCommit = [
    ...new Set(
      local
        .map(({ source }) => source)
        .filter((path) => SHARED_TASKS.test(path)),
    ),
  ];
  if (local.length === 0) {
    process.stdout.write(
      `FAIL  ${root}: no local mise tasks (contract not adopted)\n`,
    );
    return { failures: 1, environmentFailure: false };
  }
  const resolved = new Set(
    local.flatMap((task) => [task.name, ...task.aliases]),
  );
  const tomlPath = `${root}/mise.toml`;
  const waiver = (await exists(tomlPath))
    ? waivers(topLevelToml(await readFile(tomlPath, "utf8")))
    : { active: new Set<string>(), reasonless: [] };
  let failures = 0;
  let warnings = 0;
  for (const token of waiver.reasonless) {
    process.stdout.write(
      `WARN  waiver for '${token}' has no ' -- <reason>' — inert (reason is required)\n`,
    );
    warnings += 1;
  }
  for (const token of waiver.active) {
    if (
      !token.startsWith("place:") &&
      ![...hard, ...soft, ...jj].includes(token)
    ) {
      process.stdout.write(
        `WARN  waiver names unknown token '${token}' — inert (not in the contract)\n`,
      );
      warnings += 1;
    }
  }
  for (const token of hard) {
    if (resolved.has(token)) process.stdout.write(`OK    ${token}\n`);
    else if (waiver.active.has(token))
      process.stdout.write(`WAIVE ${token} (mise.toml waiver)\n`);
    else {
      process.stdout.write(
        `FAIL  ${token} — unresolved: mise run ${token} would die with 'no task ${token} found'\n`,
      );
      failures += 1;
    }
  }
  for (const token of soft) {
    if (resolved.has(token)) process.stdout.write(`OK    ${token}\n`);
    else if (waiver.active.has(token)) process.stdout.write(`WAIVE ${token}\n`);
    else {
      process.stdout.write(`WARN  ${token} — unresolved (soft token)\n`);
      warnings += 1;
    }
  }
  if (await exists(`${root}/.jj`))
    failures += reportJjTokens(jj, resolved, waiver.active);
  if (await exists(tomlPath)) {
    const source = await readFile(tomlPath, "utf8");
    const parsedConfig = toolConfigSchema.safeParse(Bun.TOML.parse(source));
    if (!parsedConfig.success) return { failures: 0, environmentFailure: true };
    const config = parsedConfig.data;
    for (const include of await missingIncludes(
      root,
      config.task_config.includes,
    )) {
      process.stdout.write(
        `FAIL  includes: ${include} is not there, and mise leaves its tasks out without a word; restore the file or remove the line from [task_config] in mise.toml\n`,
      );
      failures += 1;
    }
    const included = (
      await Promise.all(
        config.task_config.includes.map((include) =>
          includedFiles(root, include),
        ),
      )
    )
      .flat()
      .concat(byCommit);
    for (const { name, file } of await joinedTasks(source, included)) {
      process.stdout.write(
        `FAIL  joined: task '${name}' has no run in mise.toml, so mise joins it with the one in ${relative(root, file)} and runs both, its depends first; name a static check lint:<name>, add what only check runs to test, or give it a run\n`,
      );
      failures += 1;
    }
    const bodies = taskBodies(source);
    for (const file of await taskSources(
      root,
      config.task_config.includes,
      byCommit,
    )) {
      bodies.push(
        ...taskBodies(await Bun.file(file).text(), true).map(
          ({ name, body }) => ({
            name: relative(root, file) + ":" + name,
            body,
          }),
        ),
      );
    }
    // The copies of dotfiles bring the runtimes that every repository has alike.
    const shared = Bun.file(join(root, ".config/mise/conf.d/publishing.toml"));
    const tools = declaredTools(source).union(
      declaredTools((await shared.exists()) ? await shared.text() : ""),
    );
    const [bodyFailures, bodyWarnings] = checkBodies(bodies, tools);
    warnings += await reportPlaces(root, bodies, waiver.active);
    failures += bodyFailures;
    warnings += bodyWarnings;
    failures += checkPins(source);
  }

  // Where a name has a colon, a hyphen joins the words of one part: lint:fmt-rust, since the shared lint:* does not take lint:fmt:rust.
  const hyphens = local
    .map((task) => task.name)
    .filter((name) => name.includes("-") && !name.includes(":"));
  if (hyphens.length > 0) {
    process.stdout.write(
      `WARN  grammar: hyphen where a colon separates (object:action): ${hyphens.join(" ")}\n`,
    );
    warnings += 1;
  }
  const inversions = segmentInversions(local.map((task) => task.name));
  if (inversions.length > 0) {
    process.stdout.write(
      `WARN  grammar: object word both leads and ends task names (object first, action after; an environment is an argument): ${inversions.join(" ")}\n`,
    );
    warnings += 1;
  }
  // The shared publishing file runs the parts itself, so that it can record what passed.
  const checkTask =
    local.find((task) => task.name === "check:parts") ??
    local.find((task) => task.name === "check");
  if (checkTask?.depends.length === 0) {
    process.stdout.write(
      "WARN  grammar: check has empty depends (check = all-gates aggregate)\n",
    );
    warnings += 1;
  }
  const badDependencies = new Set<string>();
  for (const dependency of local.flatMap((task) => task.depends)) {
    const name = dependencyName(dependency);
    if (name !== undefined && !name.includes("*") && !resolved.has(name))
      badDependencies.add(name);
  }
  if (badDependencies.size > 0) {
    process.stdout.write(
      `WARN  grammar: depends reference unresolved task(s): ${[...badDependencies].join(" ")}\n`,
    );
    warnings += 1;
  }
  process.stdout.write(
    `—     mise-contract: ${failures} hard, ${warnings} warn (${root})\n`,
  );
  return { failures, environmentFailure: false };
}

/**
 * Grammar rule 7: the first segment names the object a task acts on, later segments the action.
 * A word that leads one task name and ends another (`testnet:publish` beside `deploy:testnet`)
 * splits one object's tasks across two prefixes. A contract verb is exempt in either place: last
 * it is the action (`okf:lint`, rule 2's `X:check`), first it is a verb namespace whose object
 * comes last on purpose (`lint:bun`, `test:android`; rules 4–5).
 * Returns `word(lead-example,end-example)` per word.
 */
const VERB_NAMESPACES = new Set([
  "setup",
  "fmt",
  "lint",
  "test",
  "up",
  "check",
  "commit",
  "pull",
  "push",
  "hook",
]);

export function segmentInversions(names: readonly string[]): string[] {
  const split = names
    .map((name) => name.split(":"))
    .filter((segments) => segments.length >= 2);
  const leads = new Map<string, string>();
  const ends = new Map<string, string>();
  for (const segments of split) {
    const name = segments.join(":");
    const first = segments[0] ?? "";
    const last = segments.at(-1) ?? "";
    if (!leads.has(first)) leads.set(first, name);
    if (VERB_NAMESPACES.has(last) || VERB_NAMESPACES.has(first)) continue;
    if (!ends.has(last)) ends.set(last, name);
  }
  return [...leads]
    .filter(([word]) => ends.has(word))
    .map(([word, lead]) => `${word}(${lead},${ends.get(word) ?? ""})`)
    .toSorted();
}

async function main(): Promise<void> {
  const parsed = cli(
    {
      name: "mise-contract.ts",
      parameters: ["[roots...]"],
      strictFlags: true,
    },
    undefined,
    Bun.argv.slice(2),
  );
  if (Bun.which("mise") === null) {
    process.stdout.write("ENV mise not installed\n");
    process.exit(2);
  }
  let failures = 0;
  let environmentFailure = false;
  for (const root of parsed._.length === 0 ? ["."] : parsed._) {
    const result = await check(root);
    failures += result.failures;
    environmentFailure ||= result.environmentFailure;
  }
  let code: number;
  if (environmentFailure) code = 2;
  else if (failures === 0) code = 0;
  else code = 1;
  process.exit(code);
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    process.stderr.write(
      `ENV ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  });
