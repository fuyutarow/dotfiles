// Immutable render inputs, shared by link:dots, render-home and doctor's reference render.
// No live checkout dependencies or node_modules links enter an immutable export.
import { readFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { fileFailure, existsNow } from "@dotfiles/shared/src/files.ts";
import { run } from "@dotfiles/shared/src/program.ts";
import { z } from "@dotfiles/hooks/zod.ts";

export const RENDER_INPUTS = [
  "agents/claude/settings.json",
  "agents/codex/hooks.json",
  "agents/claude/CLAUDE.md",
  "agents/hooks",
  "tools/shared/src",
  "tools/shared/package.json",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "standard-presets/typescript/tsconfig.json",
  "tools/tool-tiers/package.json",
  "tools/tool-tiers/src/tool-tiers.ts",
  "tools/tool-tiers/src/tool-commands.ts",
  "tools/tool-tiers/src/tool-commands.tsv",
  "tools/tool-tiers/src/installer.ts",
  "mise.toml",
  "config/zsh/timezone",
  "tools/repo/package.json",
  "tools/repo/render-home.ts",
  "tools/repo/render-source.ts",
  "tools/repo/hook-registry.ts",
  "tools/repo/config-registry.ts",
  "tools/repo/core-tools.ts",
];

/** The declarations of one revision cannot be had, so nothing is rendered. */
export class RenderSourceRefused extends TaggedError("RenderSourceRefused")<{
  message: string;
}> {}

const refuse = (message: string) =>
  Result.err(new RenderSourceRefused({ message }));

async function jj(
  root: string,
  args: string[],
): Promise<Result<string, RenderSourceRefused>> {
  const result = await run(["jj", "--no-pager", "--color", "never", ...args], {
    timeoutMs: 10_000,
    cwd: root,
  });
  if (result.isErr())
    return refuse(
      `render source: jj ${args[0]} failed: ${result.error.message}`,
    );
  const { stdout, stderr } = result.value;
  return stderr.includes("Refused to snapshot")
    ? refuse(`render source: jj ${args[0]} failed: ${stderr.trim()}`)
    : Result.ok(stdout);
}

async function hasJj(
  root: string,
): Promise<Result<boolean, RenderSourceRefused>> {
  const result = await Result.tryPromise({
    try: () => stat(join(root, ".jj")),
    catch: fileFailure(join(root, ".jj")),
  });
  if (result.isOk()) return Result.ok(true);
  return result.error._tag === "FileAbsent"
    ? Result.ok(false)
    : refuse(result.error.message);
}

/** Check before link:dots changes any home path. Explicit working-copy rendering is local only. */
export async function renderRefusal(
  root: string,
  fromWorkingCopy = false,
  revision?: string,
): Promise<Result<void, RenderSourceRefused>> {
  if (fromWorkingCopy && revision !== undefined)
    return refuse(
      "--from-working-copy cannot be combined with a deployment render revision",
    );
  const committed = await hasJj(root);
  if (committed.isErr()) return Result.err(committed.error);
  if (fromWorkingCopy || !committed.value) return Result.ok();
  // jj's first run in a copied checkout creates its per-repo config and exits 1; the second works.
  const first = await jj(root, ["status"]);
  const snapped = first.isErr() ? await jj(root, ["status"]) : first;
  if (snapped.isErr()) return Result.err(snapped.error);
  const dirty = await jj(root, [
    "--ignore-working-copy",
    "diff",
    "--from",
    "@-",
    "--to",
    "@",
    "-T",
    'path ++ "\\0"',
    "--",
    ...RENDER_INPUTS,
  ]);
  if (dirty.isErr()) return Result.err(dirty.error);
  const paths = dirty.value.split("\0").filter(Boolean);
  if (paths.length === 0) return Result.ok();
  return refuse(
    `uncommitted render inputs: ${JSON.stringify(paths)}; refusing to render $HOME. Commit them first, or use mise run link:dots -- --from-working-copy for an explicit local render\nDOTFILES_RENDER_REFUSAL_V1=${JSON.stringify({ reason: "foreign-wip", paths })}`,
  );
}

/** Restore only inside a disposable export, using its own lockfile and the local cache.
 * Callers own cleanup and must not pass the real checkout. No network or lifecycle scripts. */
export async function restoreRenderDependencies(
  root: string,
): Promise<Result<void, RenderSourceRefused>> {
  const installed = await run(
    [
      process.execPath,
      "install",
      "--frozen-lockfile",
      "--offline",
      "--production",
      "--ignore-scripts",
      "--no-progress",
    ],
    {
      timeoutMs: 60_000,
      cwd: root,
      // Doctor renders into a scratch HOME; package cache belongs to the operator.
      env: {
        ...process.env,
        BUN_INSTALL_CACHE_DIR:
          process.env["BUN_INSTALL_CACHE_DIR"] ??
          join(
            process.env["COMMAND_TARGET_HOME"] ?? homedir(),
            ".bun/install/cache",
          ),
      },
    },
  );
  if (installed.isOk()) return Result.ok();
  const failure = installed.error;
  return refuse(
    failure._tag === "ProgramFailed"
      ? `render dependencies: frozen install exited ${failure.exitCode}: ${(failure.stderr + failure.stdout).slice(0, 4000)}`
      : `render dependencies: ${failure.message}`,
  );
}

export type RenderSource = {
  root: string;
  description: string;
  release: () => Promise<void>;
};

const PathsSchema = z.object({
  compilerOptions: z.object({
    paths: z.record(z.string(), z.array(z.string())).default({}),
  }),
});
const ImportsSchema = z.object({
  imports: z.record(z.string(), z.string()).default({}),
});

/** `@dotfiles/<name>/*` → its directory, from the root tsconfig `paths` that Bun resolves with. */
async function workspaceDirs(root: string): Promise<Map<string, string>> {
  const file = Bun.file(join(root, "tsconfig.json"));
  if (!(await file.exists())) return new Map();
  const parsed = PathsSchema.safeParse(Bun.JSONC.parse(await file.text()));
  if (!parsed.success) return new Map();
  return new Map(
    Object.entries(parsed.data.compilerOptions.paths).flatMap(
      ([pattern, [target]]) =>
        pattern.endsWith("/*") && target?.endsWith("/*") === true
          ? [[pattern.slice(0, -1), join(root, target.slice(0, -1))]]
          : [],
    ),
  );
}

/** A `#alias/…` specifier through the nearest package.json "imports" above `from`. */
function aliasPath(
  root: string,
  from: string,
  specifier: string,
): string | null {
  let dir = dirname(from);
  while (dir.startsWith(root) && !existsNow(join(dir, "package.json")))
    dir = dirname(dir);
  const parsed = Result.try(() =>
    ImportsSchema.safeParse(
      Bun.JSONC.parse(readFileSync(join(dir, "package.json"), "utf8")),
    ),
  );
  if (parsed.isErr() || !parsed.value.success) return null;
  const match = Object.entries(parsed.value.data.imports).find(
    ([key]) => key.endsWith("*") && specifier.startsWith(key.slice(0, -1)),
  );
  if (match === undefined) return null;
  const [key, target] = match;
  return join(dir, target.replace("*", specifier.slice(key.length - 1)));
}

const IMPORT_SCANNER = new Bun.Transpiler({ loader: "tsx" });

/** Only the renderer's reachable imports require dependencies; unused manifests do not. */
export async function renderNeedsDependencies(
  root: string,
  entries = ["tools/repo/render-home.ts"],
): Promise<boolean> {
  const pending = entries.map((entry) => join(root, entry));
  const visited = new Set<string>();
  const packages = await workspaceDirs(root);
  const localPath = (from: string, specifier: string): string | null => {
    if (specifier.startsWith(".")) return resolve(dirname(from), specifier);
    if (specifier.startsWith("#")) return aliasPath(root, from, specifier);
    const owner = [...packages].find(([prefix]) =>
      specifier.startsWith(prefix),
    );
    return owner === undefined
      ? null
      : join(owner[1], specifier.slice(owner[0].length));
  };
  while (pending.length > 0) {
    const path = pending.pop();
    if (path === undefined || visited.has(path)) continue;
    visited.add(path);
    const file = Bun.file(path);
    if (!(await file.exists()) || !/\.[cm]?[jt]sx?$/u.test(path)) continue;
    const source = await file.text();
    // The parser, not a regex: comments and strings that read like imports are not imports.
    const imports = IMPORT_SCANNER.scanImports(source)
      .map((entry) => entry.path)
      .filter((specifier) => !/^(?:node:|bun:|bun$)/u.test(specifier));
    // Workspace packages (@dotfiles/*, through the exported tsconfig `paths`) and package-internal
    // aliases (#…, through package.json "imports") need no install; only third-party packages do.
    if (
      imports.some(
        (specifier) =>
          !specifier.startsWith(".") &&
          !specifier.startsWith("#") &&
          !specifier.startsWith("@dotfiles/"),
      )
    )
      return true;
    pending.push(
      ...imports
        .map((specifier) => localPath(path, specifier))
        .filter((target) => target !== null),
    );
  }
  return false;
}

export async function prepareRenderSource(
  root: string,
  fromWorkingCopy = false,
  revision?: string,
): Promise<Result<RenderSource, RenderSourceRefused>> {
  const refused = await renderRefusal(root, fromWorkingCopy, revision);
  if (refused.isErr()) return Result.err(refused.error);
  const committed = await hasJj(root);
  if (committed.isErr()) return Result.err(committed.error);
  if (fromWorkingCopy || (!committed.value && revision === undefined))
    return Result.ok({
      root,
      description: "working copy",
      release: async () => {},
    });
  const id = await jj(root, [
    "--ignore-working-copy",
    "log",
    "--no-graph",
    "-r",
    revision ?? "alpha",
    "-T",
    "commit_id",
  ]);
  if (id.isErr()) return Result.err(id.error);
  const commit = id.value.trim();
  if (!/^[0-9a-f]{40,64}$/u.test(commit))
    return refuse("render revision must resolve to exactly one commit");
  const listed = await jj(root, [
    "--ignore-working-copy",
    "file",
    "list",
    "-r",
    commit,
    "-T",
    'path ++ "\\0"',
    "--",
    ...RENDER_INPUTS,
  ]);
  if (listed.isErr()) return Result.err(listed.error);
  const scratch = await mkdtemp(join(tmpdir(), "dotfiles-render-"));
  const release = () => rm(scratch, { recursive: true, force: true });
  const paths = listed.value.split("\0").filter(Boolean);
  // Bound parallel jj readers; no full checkout, workspace registration or live-input copying.
  const copyOne = async (
    path: string,
  ): Promise<Result<void, RenderSourceRefused>> => {
    const text = await jj(root, [
      "--ignore-working-copy",
      "file",
      "show",
      "-r",
      commit,
      "--",
      `root-file:${JSON.stringify(path)}`,
    ]);
    if (text.isErr()) return Result.err(text.error);
    const written = await Result.tryPromise({
      try: () => Bun.write(join(scratch, path), text.value),
      catch: fileFailure(join(scratch, path)),
    });
    return written.isOk() ? Result.ok() : refuse(written.error.message);
  };
  for (let offset = 0; offset < paths.length; offset += 8) {
    const copies = await Promise.all(
      paths.slice(offset, offset + 8).map((path) => copyOne(path)),
    );
    const failed = copies.find((copy) => copy.isErr());
    if (failed?.isErr() === true) {
      await release();
      return Result.err(failed.error);
    }
  }
  // Restore only dependencies actually imported by this revision's renderer.
  if (
    paths.includes("package.json") &&
    paths.includes("bun.lock") &&
    (await renderNeedsDependencies(scratch))
  ) {
    const restored = await restoreRenderDependencies(scratch);
    if (restored.isErr()) {
      await release();
      return Result.err(restored.error);
    }
  }
  return Result.ok({
    root: scratch,
    description: `commit ${commit}`,
    release,
  });
}
