// Static liveness check for deployed $HOME surfaces that execute or link into this checkout.
// Consumer: humans/CI running `mise run lint:live-refs`; output is verdict lines.
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { constants } from "node:fs";
import {
  access,
  lstat,
  readFile,
  readlink,
  realpath,
  readdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cli } from "cleye";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import { LINKS, type When } from "#root/config-registry.ts";
import { expandHome } from "@dotfiles/shared/src/shell-text.ts";

type Os = "mac" | "wsl" | "linux";
type Roots = { repo: string; home: string; os: Os };

// A declaration or config file this check cannot read. `message` is printed after "FATAL: ".
class LiveRefsFatal extends TaggedError("LiveRefsFatal")<{
  message: string;
}> {}

const REPAIR =
  "restore the file or remove the reference in the same commit; after landing declarations, run `mise run deps && mise run link:dots` to refresh deployed files";

function applies(when: When, os: Os): boolean {
  return (
    when === "all" ||
    (when === "mac" && os === "mac") ||
    (when === "wsl" && os === "wsl") ||
    (when === "linux" && os === "linux") ||
    (when === "not-mac" && os !== "mac")
  );
}

async function under(path: string, root: string): Promise<boolean> {
  // macOS exposes /var as a symlink to /private/var. Missing targets cannot be passed directly
  // to realpath, so canonicalize through their nearest existing parent before comparing.
  const rel = relative(
    await resolveMissingPath(resolve(root)),
    await resolveMissingPath(resolve(path)),
  );
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

async function attempt<T>(path: string, operation: () => Promise<T>) {
  return Result.tryPromise({
    try: () => Promise.resolve().then(operation),
    catch: fileFailure(path),
  });
}

/** Undefined when nothing is at the path; a failure when it cannot be inspected. */
async function lstatMaybe(path: string) {
  const stat = await attempt(path, () => lstat(path));
  if (stat.isOk()) return Result.ok(stat.value);
  return stat.error._tag === "FileAbsent"
    ? Result.ok(undefined)
    : Result.err(stat.error);
}

async function pointsIntoRepo(path: string, repo: string): Promise<boolean> {
  if (await under(path, repo)) return true;
  const canonical = await attempt(path, () =>
    realpath(path, { encoding: "utf8" }),
  );
  if (canonical.isOk()) return under(canonical.value, repo);
  const stat = await attempt(path, () => lstat(path));
  // A link that cannot be inspected is checked, not skipped.
  if (stat.isErr()) return stat.error._tag === "FileUnusable";
  if (stat.value.isSymbolicLink()) {
    const raw = await readlink(path);
    return pointsIntoRepo(
      isAbsolute(raw) ? raw : resolve(dirname(path), raw),
      repo,
    );
  }
  const parent = dirname(path);
  if (parent === path) return false;
  const parentRealpath = await attempt(parent, () =>
    realpath(parent, { encoding: "utf8" }),
  );
  return parentRealpath.isOk()
    ? under(parentRealpath.value, repo)
    : pointsIntoRepo(parent, repo);
}

async function resolveMissingPath(path: string): Promise<string> {
  // Unreadable falls through to realpath and the lexical walk, which only names the target.
  const stat = (await lstatMaybe(path)).unwrapOr(undefined);
  if (stat?.isSymbolicLink() === true) {
    const raw = await readlink(path);
    return resolveMissingPath(
      isAbsolute(raw) ? raw : resolve(dirname(path), raw),
    );
  }
  const canonical = await attempt(path, () =>
    realpath(path, { encoding: "utf8" }),
  );
  if (canonical.isOk()) return canonical.value;
  const parent = dirname(path);
  if (parent === path) return path;
  return join(await resolveMissingPath(parent), path.slice(parent.length + 1));
}

async function checkRepoPath(
  surface: string,
  path: string,
  roots: Roots,
  out: string[],
): Promise<void> {
  const expanded = expandHome(path, roots.home);
  const absolute = isAbsolute(expanded)
    ? expanded
    : resolve(roots.repo, expanded);
  const resolved = await resolveMissingPath(absolute);
  if (!(await pointsIntoRepo(resolved, roots.repo))) return;
  const present = await attempt(absolute, () =>
    access(absolute, constants.F_OK),
  );
  if (present.isErr()) {
    out.push(
      present.error._tag === "FileAbsent"
        ? `FAIL ${surface} → missing target ${resolved}; ${REPAIR}`
        : `FAIL ${surface} → cannot inspect ${resolved}: ${present.error.message}`,
    );
  }
}

async function checkLinkedPath(
  surface: string,
  path: string,
  roots: Roots,
  out: string[],
): Promise<void> {
  const found = await lstatMaybe(path);
  if (found.isErr())
    out.push(
      `FAIL ${surface} → cannot inspect ${path}: ${found.error.message}`,
    );
  if (found.isErr() || found.value?.isSymbolicLink() !== true) return;
  const raw = await readlink(path);
  const target = isAbsolute(raw) ? raw : resolve(dirname(path), raw);
  if (await pointsIntoRepo(target, roots.repo)) {
    await checkRepoPath(surface, target, roots, out);
  }
}

async function checkCommand(
  surface: string,
  command: string,
  roots: Roots,
  out: string[],
): Promise<void> {
  const tokens = command.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/gu) ?? [];
  const words = tokens.map((token) =>
    token.replace(/^(?:"(.*)"|'(.*)')$/u, "$1$2"),
  );
  let runnerDir: string | undefined;
  for (const word of words) {
    runnerDir = await checkCommandWord(word, runnerDir, surface, roots, out);
  }
}

async function checkCommandWord(
  word: string,
  runnerDir: string | undefined,
  surface: string,
  roots: Roots,
  out: string[],
): Promise<string | undefined> {
  if (word.startsWith("~") || isAbsolute(word)) {
    const expanded = expandHome(word, roots.home);
    const absolute = isAbsolute(expanded)
      ? expanded
      : resolve(roots.repo, expanded);
    if (!(await pointsIntoRepo(absolute, roots.repo))) return runnerDir;
    await checkRepoPath(surface, absolute, roots, out);
    return absolute.endsWith("/run.sh") ? dirname(absolute) : runnerDir;
  }
  if (runnerDir !== undefined && /^[\w.-]+\.ts$/u.test(word)) {
    await checkRepoPath(surface, join(runnerDir, word), roots, out);
  }
  return runnerDir;
}

async function commandsIn(
  value: unknown,
  surface: string,
  roots: Roots,
  out: string[],
  source?: { text: string; offset: number },
): Promise<void> {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries())
      await commandsIn(entry, `${surface}[${index}]`, roots, out, source);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "command" && typeof child === "string") {
      await checkCommand(
        commandReference(surface, child, source),
        child,
        roots,
        out,
      );
    } else {
      await commandsIn(child, `${surface}.${key}`, roots, out, source);
    }
  }
}

function commandReference(
  surface: string,
  command: string,
  source?: { text: string; offset: number },
): string {
  const encoded = JSON.stringify(command);
  const offset = source?.text.indexOf(encoded, source.offset) ?? -1;
  const line =
    offset < 0
      ? 1
      : (source?.text.slice(0, offset).replaceAll(/[^\n]/gu, "").length ?? 0) +
        1;
  if (source !== undefined && offset >= 0)
    source.offset = offset + encoded.length;
  return `${surface.replace(/(\.json).*$/u, "$1")}:${line} (${surface})`;
}

function referenceLine(source: string | undefined, value: string): number {
  const offset = source?.indexOf(JSON.stringify(value)) ?? -1;
  return offset < 0
    ? 1
    : (source?.slice(0, offset).replaceAll(/[^\n]/gu, "").length ?? 0) + 1;
}

async function readJson(path: string): Promise<Result<unknown, LiveRefsFatal>> {
  const parsed = jsonOf(z.unknown()).safeParse(await readFile(path, "utf8"));
  if (parsed.success) return Result.ok(parsed.data);
  return Result.err(
    new LiveRefsFatal({
      message: `${path}: cannot read JSON: ${parsed.error.message}`,
    }),
  );
}

async function checkLinks(roots: Roots, out: string[]): Promise<void> {
  for (const [when, , destination] of LINKS) {
    if (applies(when, roots.os)) {
      await checkLinkedPath(
        `deployed link ~/${destination}`,
        join(roots.home, destination),
        roots,
        out,
      );
    }
  }

  const skillLinks = [
    ".claude/commands",
    ".codex/AGENTS.md",
    ".codex/prompts",
    ".agents/skills",
    ".gemini/antigravity/global_workflows",
  ];
  for (const destination of skillLinks) {
    await checkLinkedPath(
      `deployed link ~/${destination}`,
      join(roots.home, destination),
      roots,
      out,
    );
  }
  const claudeSkills = join(roots.home, ".claude/skills");
  const listed = await attempt(claudeSkills, () =>
    readdir(claudeSkills, { withFileTypes: true }),
  );
  if (listed.isErr() && listed.error._tag === "FileUnusable")
    out.push(`FAIL ${claudeSkills} → cannot list: ${listed.error.message}`);
  const skillEntries = listed.unwrapOr([]);
  if (skillEntries.length > 0) {
    for (const name of skillEntries
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => entry.name)) {
      await checkLinkedPath(
        `deployed skill ~/${join(".claude/skills", name)}`,
        join(claudeSkills, name),
        roots,
        out,
      );
    }
  }
}

async function checkHookRegistry(
  roots: Roots,
  out: string[],
): Promise<Result<void, LiveRefsFatal>> {
  const raw = await readFile(
    join(roots.repo, "agents/hooks/hooks.toml"),
    "utf8",
  );
  const decoded = Result.try({
    try: () => Bun.TOML.parse(raw),
    catch: (cause: unknown) =>
      new LiveRefsFatal({
        message: `agents/hooks/hooks.toml: cannot parse registry: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  if (decoded.isErr()) return Result.err(decoded.error);
  const parsed = z
    .object({
      hook: z
        .array(
          z.object({
            script: z.unknown().optional(),
            vendors: z.unknown().optional(),
          }),
        )
        .optional(),
    })
    .safeParse(decoded.value);
  if (!parsed.success)
    return Result.err(
      new LiveRefsFatal({
        message: `agents/hooks/hooks.toml: cannot validate registry: ${parsed.error.message}`,
      }),
    );
  for (const [index, hook] of (parsed.data.hook ?? []).entries()) {
    if (typeof hook.script !== "string") continue;
    const script = join(roots.repo, "agents/hooks", hook.script);
    if (Array.isArray(hook.vendors) && hook.vendors.length > 0) {
      await checkRepoPath(
        `declared agents/hooks/hooks.toml:${referenceLine(raw, hook.script)} hook[${index}]`,
        script,
        roots,
        out,
      );
    }
  }
  return Result.ok(undefined);
}

async function findingsResult(
  roots: Roots,
): Promise<Result<string[], LiveRefsFatal>> {
  const out: string[] = [];
  await checkLinks(roots, out);

  for (const [surface, path] of [
    [
      "deployed ~/.claude/settings.json",
      join(roots.home, ".claude/settings.json"),
    ],
    ["deployed ~/.codex/hooks.json", join(roots.home, ".codex/hooks.json")],
  ] as const) {
    const content = await attempt(path, () => readFile(path, "utf8"));
    if (content.isErr() && content.error._tag === "FileUnusable")
      out.push(`FAIL ${path} → cannot read: ${content.error.message}`);
    if (content.isErr()) continue;
    const json = await readJson(path);
    if (json.isErr()) return Result.err(json.error);
    await commandsIn(json.value, surface, roots, out, {
      text: content.value,
      offset: 0,
    });
  }
  for (const [surface, path] of [
    [
      "declared agents/claude/settings.json",
      join(roots.repo, "agents/claude/settings.json"),
    ],
    [
      "declared agents/codex/hooks.json",
      join(roots.repo, "agents/codex/hooks.json"),
    ],
  ] as const) {
    const content = await attempt(path, () => readFile(path, "utf8"));
    if (content.isErr() && content.error._tag === "FileUnusable")
      out.push(`FAIL ${path} → cannot read: ${content.error.message}`);
    if (content.isErr()) continue;
    const json = await readJson(path);
    if (json.isErr()) return Result.err(json.error);
    await commandsIn(json.value, surface, roots, out, {
      text: content.value,
      offset: 0,
    });
  }
  const registry = await checkHookRegistry(roots, out);
  if (registry.isErr()) return Result.err(registry.error);

  const packagePath = join(roots.repo, "package.json");
  const packageText = await readFile(packagePath, "utf8");

  const pkgJson = await readJson(packagePath);
  if (pkgJson.isErr()) return Result.err(pkgJson.error);
  const parsedPkg = z
    .object({ bin: z.record(z.string(), z.unknown()).optional() })
    .safeParse(pkgJson.value);
  const pkg = parsedPkg.success ? parsedPkg.data : {};
  for (const [name, target] of Object.entries(pkg.bin ?? {})) {
    if (typeof target === "string") {
      await checkRepoPath(
        `package.json bin ${name}:${referenceLine(packageText, target)}`,
        join(roots.repo, target),
        roots,
        out,
      );
    }
  }
  return Result.ok(out);
}

export async function findings(roots: Roots): Promise<string[]> {
  return (await findingsResult(roots)).unwrap();
}

function systemOs(): Os | undefined {
  if (process.platform === "darwin") return "mac";
  if (process.platform !== "linux") return undefined;
  return isWslDistro() ? "wsl" : "linux";
}

async function main(): Promise<void> {
  const parsed = cli({
    name: "live-refs.ts",
    strictFlags: true,

    parameters: [],
  });
  if (parsed._.length > 0) {
    process.stderr.write(`unexpected positional argument: ${parsed._[0]}\n`);
    process.exitCode = 2;
    return;
  }
  const home = process.env["HOME"] ?? homedir();
  const repo = process.env["DOTFILES"] ?? REPO_ROOT;
  const os = systemOs();
  if (os === undefined) {
    process.stderr.write(`FATAL: unsupported platform: ${process.platform}\n`);
    process.exitCode = 2;
    return;
  }
  const result = await findingsResult({ home, repo, os });
  if (result.isErr()) {
    process.stderr.write(`FATAL: ${result.error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (result.value.length > 0) {
    result.value.forEach((line) => {
      process.stderr.write(`${line}\n`);
    });
    process.exitCode = 1;
    return;
  }
  process.stdout.write("PASS live repo references resolve\n");
}

if (import.meta.main) {
  const result = await Result.tryPromise({
    try: main,
    catch: (cause: unknown) =>
      new LiveRefsFatal({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  result.match({
    ok: () => {},
    err: (error) => {
      process.stderr.write(
        `FATAL: live-refs check could not run: ${error.message}\n`,
      );
      process.exitCode = 2;
    },
  });
}
