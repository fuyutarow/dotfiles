// Production roots are derived from the declarations that expose files to users.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { miseTaskFiles, miseTasks } from "@dotfiles/shared/src/mise-tasks.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "@dotfiles/shared/src/zod.ts";

// A declaration this gate cannot read. `message` is printed after "FATAL knip gate: ".
class KnipGateFatal extends TaggedError("KnipGateFatal")<{
  message: string;
}> {}

const finding = z.object({
  file: z.string().min(1),
  kind: z.string().min(1),
  name: z.string().min(1),
});
const exceptions = z.object({
  exception: z.array(
    finding.extend({
      reason: z.string().trim().min(1),
      keeper: z.string().trim().min(1),
    }),
  ),
});
const report = z.object({ issues: z.array(z.record(z.string(), z.unknown())) });
const items = z.array(z.object({ name: z.string().min(1) }));
type Finding = z.infer<typeof finding>;
const key = (f: Finding) => JSON.stringify([f.file, f.kind, f.name]);
function skillReference(skill: string, reference: string): string {
  if (reference.startsWith("~/dotfiles/"))
    return reference.slice("~/dotfiles/".length);
  if (reference.startsWith("agents/")) return reference;
  return `${dirname(skill)}/${reference}`;
}
function readSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
): Result<T, KnipGateFatal> {
  const result = schema.safeParse(value);
  return result.success
    ? Result.ok(result.data)
    : Result.err(new KnipGateFatal({ message: result.error.message }));
}

// The findings of one Knip issue row: its file, and one finding per named item of every other kind.
function issueFindings(
  issue: Record<string, unknown>,
): Result<Finding[], KnipGateFatal> {
  const file = readSchema(z.string().min(1), issue["file"]);
  if (file.isErr()) return Result.err(file.error);
  const found: Finding[] = [];
  for (const [kind, value] of Object.entries(issue)) {
    if (kind === "file") continue;
    const names = readSchema(items, value);
    if (names.isErr()) return Result.err(names.error);
    for (const item of names.value)
      found.push({ file: file.value, kind, name: item.name });
  }
  return Result.ok(found);
}

export function evaluateKnipOutput(
  reportText: string,
  exceptionText: string,
): Result<{ findings: Finding[]; messages: string[] }, KnipGateFatal> {
  const parsed = report.safeParse(Bun.JSONC.parse(reportText));
  const ledger = exceptions.safeParse(Bun.TOML.parse(exceptionText));
  if (!parsed.success || !ledger.success)
    return Result.ok({
      findings: [],
      messages: ["FATAL invalid Knip report or exception ledger"],
    });
  const findings: Finding[] = [];
  for (const issue of parsed.data.issues) {
    const issueRows = issueFindings(issue);
    if (issueRows.isErr()) return Result.err(issueRows.error);
    findings.push(...issueRows.value);
  }
  const found = new Set(findings.map((f) => key(f)));
  const allowed = new Set(ledger.data.exception.map((f) => key(f)));
  if (allowed.size !== ledger.data.exception.length)
    return Result.ok({
      findings,
      messages: ["FATAL duplicate Knip exceptions"],
    });
  const messages = [
    ...findings
      .filter((f) => !allowed.has(key(f)))
      .map((f) => `UNLISTED ${f.file} ${f.kind} ${f.name}`),
    ...ledger.data.exception
      .filter((f) => !found.has(key(f)))
      .map((f) => `STALE ${f.file} ${f.kind} ${f.name}`),
  ];
  return Result.ok({ findings, messages });
}

// Only operating-system supplied commands and bootstrap installers are listed here;
// package commands come from the repository's installer declarations below.
const osBinaries = [
  "brew", // Homebrew bootstraps the declared packages.
  "osascript",
  "pbcopy",
  "defaults",
  "softwareupdate",
  "killall", // macOS
  "notify-send",
  "chsh",
  "pgrep",
  "lsattr", // Linux (lsattr: e2fsprogs)
];

// Called as a plain list by the tests: a malformed mise.toml is a broken declaration, and
// `unwrap` makes it fail the run loudly rather than return a partial list.
export function declaredBinaries(
  brewfiles: string[],
  commandMap: string,
  miseText: string,
  installer: string,
): string[] {
  const packages = new Set<string>();
  const declarations = brewfiles.flatMap((source) =>
    Array.from(source.matchAll(/^\s*(?:brew|cask)\s+["']([^"']+)["']/gmu)),
  );
  for (const match of declarations) {
    const name = match[1]?.split("/").at(-1);
    if (name !== undefined) packages.add(name);
  }
  const binaries = new Set(osBinaries);
  const mapped = new Set<string>();
  for (const line of commandMap.split("\n")) {
    const [name, commands] = line.split("\t");
    if (name === undefined || commands === undefined || !packages.has(name))
      continue;
    mapped.add(name);
    if (commands === "-") continue;
    for (const command of commands.trim().split(/\s+/u)) binaries.add(command);
  }
  for (const name of packages) if (!mapped.has(name)) binaries.add(name);
  const mise = readSchema(
    z.object({ tools: z.record(z.string(), z.unknown()) }).loose(),
    Bun.TOML.parse(miseText),
  ).unwrap();
  for (const name of Object.keys(mise.tools))
    binaries.add(name.split("/").at(-1) ?? name);
  // install-mcp.ts declares both the uv package and its configurable command.
  if (
    /"tool",\s*"install",\s*"--upgrade",\s*"cocoindex-code\[full\]"/u.test(
      installer,
    )
  ) {
    const command = installer.match(
      /const cccBin = values\.cccBin \?\? "([^"]+)"/u,
    )?.[1];
    if (command !== undefined) binaries.add(command);
  }
  return [...binaries].toSorted();
}

export async function rootsResult(
  root: string,
): Promise<Result<string[], KnipGateFatal>> {
  const paths = new Set<string>();
  const add = async (path: string) => {
    const normalized = path.replace(/^\.\//u, "");
    if (
      /\.(?:[cm]?[jt]sx?)$/u.test(normalized) &&
      (await Bun.file(join(root, normalized)).exists())
    )
      paths.add(normalized);
  };
  // Generated (scripts/vendor-deps.ts): it carries whole packages, used in part.
  await add("agents/hooks/vendor/deps.js");
  // This subprocess path is assembled at runtime.
  await add("tools/shared/src/readonly-exec.ts");
  const pkg = readSchema(
    z.object({ bin: z.record(z.string(), z.string()) }),
    Bun.JSONC.parse(await Bun.file(join(root, "package.json")).text()),
  );
  if (pkg.isErr()) return Result.err(pkg.error);
  for (const path of Object.values(pkg.value.bin)) await add(path);
  const lint = readSchema(
    z.object({ jsPlugins: z.array(z.object({ specifier: z.string() })) }),
    Bun.JSONC.parse(await Bun.file(join(root, ".oxlintrc.json")).text()),
  );
  if (lint.isErr()) return Result.err(lint.error);
  for (const plugin of lint.value.jsPlugins) await add(plugin.specifier);
  // Goal Kernel is a documented operator CLI even though it is not published as a package bin.
  await add("agents/goal-kernel/cli.ts");
  const tasks = await miseTasks(root);
  if (tasks.isErr())
    return Result.err(new KnipGateFatal({ message: tasks.error.message }));
  for (const task of Object.values(tasks.value)) {
    const commands = [task.run]
      .flat()
      .flatMap((value) => (typeof value === "string" ? [value] : []));
    const matches = commands.flatMap((command) =>
      Array.from(
        command.matchAll(
          /(?:\bbun|"\$\(mise which bun\)")\s+(?:["']?)(?:(?:~\/dotfiles\/|\$\{MISE_PROJECT_ROOT\}\/|\.\/))?([\w./-]+\.(?:ts|js))\b/gu,
        ),
      ),
    );
    for (const match of matches) await add(match[1] ?? "");
  }
  // A unit lives beside the tool it runs: tools/<name>/ or agents/agx/.
  const units = [
    ...(await Array.fromAsync(
      new Bun.Glob("agents/agx/*.service").scan({ cwd: root }),
    )),
    ...(await Array.fromAsync(
      new Bun.Glob("tools/*/*.service").scan({ cwd: root }),
    )),
  ];
  for (const unit of units) {
    const text = await Bun.file(join(root, unit)).text();
    for (const match of text.matchAll(
      /^ExecStart=\/usr\/bin\/env\s+bun\s+%h\/dotfiles\/([\w./-]+\.(?:ts|js))\b/gmu,
    ))
      await add(match[1] ?? "");
  }
  const hooks = Bun.TOML.parse(
    await Bun.file(join(root, "agents/hooks/hooks.toml")).text(),
  );
  const hookData = readSchema(
    z.object({ hook: z.unknown(), vendor_hook: z.unknown() }),
    hooks,
  );
  if (hookData.isErr()) return Result.err(hookData.error);
  const hookRows = readSchema(
    z.array(z.object({ script: z.string() })),
    hookData.value.hook,
  );
  if (hookRows.isErr()) return Result.err(hookRows.error);
  for (const row of hookRows.value) await add(`agents/hooks/${row.script}`);
  const vendorRows = readSchema(
    z.array(z.object({ script: z.string() })),
    hookData.value.vendor_hook,
  );
  if (vendorRows.isErr()) return Result.err(vendorRows.error);
  for (const row of vendorRows.value) await add(`agents/${row.script}`);
  for await (const skill of new Bun.Glob("agents/skills/*/SKILL.md").scan({
    cwd: root,
  })) {
    const text = await Bun.file(join(root, skill)).text();
    for (const match of text.matchAll(
      /(?:~\/dotfiles\/)?(?:[\w.-]+\/)*scripts\/[\w./-]+\.(?:ts|js)\b/gu,
    )) {
      await add(skillReference(skill, match[0]));
    }
    for (const match of text.matchAll(
      /~\/dotfiles\/(scripts\/[\w./-]+\.(?:ts|js))\b/gu,
    ))
      await add(match[1] ?? "");
  }
  // These declarations invoke Bun subprocesses or systemd services, not imports.
  for (const [source, reference, path] of [
    ["scripts/link-dots.ts", "scripts/render-home.ts"],
    [
      "config/wsl/guest-capacity-recover.service.wsl",
      "scripts/guest-capacity-recover.ts",
    ],
    [
      "config/wsl/wsl-capacity-recover.service.wsl",
      "scripts/wsl-capacity-recover.ts",
    ],
    ["config/topgrade/topgrade.toml", "agents/codex/codex-update.ts"],
    ["agents/codex/codex-runtime.ts", "agents/codex/codex-wsl.ts"],
    ["agents/codex/windows-assets.ts", "agents/codex/windows-hook.ts"],
    [
      "tools/agent-resource-run/src/agent-resource-run.ts",
      "scope-entry.ts",
      "tools/agent-resource-run/src/scope-entry.ts",
    ],
    [
      "tools/agent-resource-run/src/agent-resource-run.ts",
      "scope-controller.ts",
      "tools/agent-resource-run/src/scope-controller.ts",
    ],
    [
      "tools/smart-open/smart-open-receiver.plist.mac",
      "tools/smart-open/src/receive.ts",
    ],
    [
      "tools/repo-retrieve/README.md",
      "views/research-record-v1.ts",
      "tools/repo-retrieve/views/research-record-v1.ts",
    ],
  ].map(([origin, second, third]) => [origin, second, third ?? second])) {
    if (
      source !== undefined &&
      reference !== undefined &&
      path !== undefined &&
      (await Bun.file(join(root, source)).text()).includes(reference)
    )
      await add(path);
  }
  // Claude invokes helpers as Bun subprocesses from its quote hook.
  const quoteHook = await Bun.file(
    join(root, "agents/claude/hooks/quote-command.ts"),
  ).text();
  for (const name of ["resolve-agent-name.ts"]) {
    if (quoteHook.includes(name)) await add(`agents/claude/hooks/${name}`);
  }
  // Codex invokes these through a deployed prompt and a registered shell shim.
  for (const [source, reference, path] of [
    [
      "agents/commands/quote.md",
      ".codex/hooks/quote-command.ts",
      "agents/codex/hooks/quote-command.ts",
    ],
    [
      "agents/codex/hooks/run-reply-rules.sh",
      'exec "$p" "$dir/enforce-reply-rules.ts"',
      "agents/codex/hooks/enforce-reply-rules.ts",
    ],
  ]) {
    if (
      source !== undefined &&
      reference !== undefined &&
      path !== undefined &&
      (await Bun.file(join(root, source)).text()).includes(reference)
    )
      await add(path);
  }
  const kernel = await Bun.file(
    join(root, "agents/goal-kernel/README.md"),
  ).text();
  for (const match of kernel.matchAll(/agents\/goal-kernel\/[\w./-]+\.ts\b/gu))
    await add(match[0]);
  for await (const manifest of new Bun.Glob(
    "standard-presets/*/preset.toml",
  ).scan({
    cwd: root,
  })) {
    const data = Bun.TOML.parse(await Bun.file(join(root, manifest)).text());
    const presetFiles = readSchema(z.object({ files: z.unknown() }), data);
    if (presetFiles.isErr()) return Result.err(presetFiles.error);
    const rows = readSchema(
      z.array(z.object({ source: z.string() })),
      presetFiles.value.files,
    );
    if (rows.isErr()) return Result.err(rows.error);
    for (const row of rows.value)
      await add(`${dirname(manifest)}/${row.source}`);
  }
  return Result.ok([...paths].toSorted());
}

// The tests call this as a plain list; a declaration that cannot be read fails loudly through `unwrap`.
export async function roots(root: string): Promise<string[]> {
  return (await rootsResult(root)).unwrap();
}

// The gate's one exit for a failure: the message on stderr, exit code 1.
function failed(message: string): number {
  process.stderr.write(`FATAL knip gate: ${message}\n`);
  return 1;
}

async function main(): Promise<number> {
  const workspaceSchema = z.object({ entry: z.array(z.string()) }).loose();
  const parsedConfig = readSchema(
    z
      .object({
        workspaces: z.record(z.string(), workspaceSchema),
        ignoreBinaries: z.array(z.string()).optional(),
      })
      .loose(),
    Bun.JSONC.parse(await Bun.file(join(REPO_ROOT, "knip.jsonc")).text()),
  );
  if (parsedConfig.isErr()) return failed(parsedConfig.error.message);
  const config = parsedConfig.value;
  const rootConfig = config.workspaces["."];
  const toolsConfig = config.workspaces["tools/*"];
  if (rootConfig === undefined || toolsConfig === undefined)
    return failed("missing workspace configuration");
  const taskFiles = await miseTaskFiles(REPO_ROOT);
  if (taskFiles.isErr()) return failed(taskFiles.error.message);
  config.ignoreBinaries = declaredBinaries(
    await Promise.all(
      ["Brewfile.core", "Brewfile.ondemand"].map((path) =>
        Bun.file(join(REPO_ROOT, path)).text(),
      ),
    ),
    await Bun.file(
      join(REPO_ROOT, "tools/tool-tiers/src/tool-commands.tsv"),
    ).text(),
    (
      await Promise.all(taskFiles.value.map((path) => Bun.file(path).text()))
    ).join("\n"),
    await Bun.file(join(REPO_ROOT, "scripts/install-mcp.ts")).text(),
  );
  const parsedManifest = readSchema(
    z.object({ workspaces: z.array(z.string()) }),
    Bun.JSONC.parse(await Bun.file(join(REPO_ROOT, "package.json")).text()),
  );
  if (parsedManifest.isErr()) return failed(parsedManifest.error.message);
  const manifest = parsedManifest.value;
  const workspaces = new Set<string>();
  for (const pattern of manifest.workspaces) {
    for await (const path of new Bun.Glob(`${pattern}/package.json`).scan({
      cwd: REPO_ROOT,
    }))
      workspaces.add(dirname(path));
  }
  const declared = await rootsResult(REPO_ROOT);
  if (declared.isErr()) return failed(declared.error.message);
  const entries = declared.value;
  rootConfig.entry = entries
    .filter(
      (p) =>
        ![...workspaces].some((workspace) => p.startsWith(`${workspace}/`)),
    )
    .map((p) => `${p}!`);
  for (const workspace of workspaces) {
    config.workspaces[workspace] ??= {
      ...toolsConfig,
      entry: [],
    };
    config.workspaces[workspace].entry.push(
      ...entries
        .filter((path) => path.startsWith(`${workspace}/`))
        .map((path) => `${path.slice(workspace.length + 1)}!`),
    );
  }
  const dir = await mkdtemp(join(tmpdir(), "dotfiles-knip-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
  const configPath = join(dir, "knip.json");
  await Bun.write(configPath, JSON.stringify(config));
  const child = Bun.spawn(
    [
      process.execPath,
      "x",
      "--no-install",
      "--bun",
      "knip",
      "--production",
      "--no-progress",
      "--reporter",
      "json",
      "--workspace",
      ".",
      ...[...workspaces]
        .toSorted()
        .flatMap((workspace) => ["--workspace", `./${workspace}`]),
      "--config",
      configPath,
    ],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit > 1 || stdout.trim() === "")
    return failed(`knip exited ${exit}: ${stderr}`);
  const result = evaluateKnipOutput(
    stdout,
    await Bun.file(join(REPO_ROOT, "scripts/lint/knip-exceptions.toml")).text(),
  );
  if (result.isErr()) return failed(result.error.message);
  for (const line of result.value.messages) process.stdout.write(`${line}\n`);
  if (result.value.messages.length === 0)
    process.stdout.write(
      `PASS knip gate: ${result.value.findings.length} findings match exceptions; ${entries.length} declared roots\n`,
    );
  return result.value.messages.length === 0 ? 0 : 1;
}
if (import.meta.main)
  process.exitCode = await main().catch((error: unknown) => {
    process.stderr.write(`FATAL knip gate: ${String(error)}\n`);
    return 1;
  });
