import { Result, errorMessage } from "@dotfiles/shared/src/result.ts";
import { access as accessPath } from "node:fs/promises";

// Consumer: human/agent. Stage verdicts; stop on the first failure. Test seams are executable
// paths LAND_MISE and LAND_SSH (argv is never interpreted by a local shell).
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cli } from "cleye";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import {
  filesets,
  validPath,
} from "@dotfiles/skill-wiring-mise-tasks/scripts/jj-precommit.ts";
import { registeredRepos } from "#root/workspace-repos.ts";
import {
  enqueue,
  landLock,
  landStateDir,
  landStateReady,
  queueStatus,
  runQueue,
} from "#root/land-queue.ts";
import { applyToolChangesets } from "#root/land-changesets.ts";
import { recordLandReleaseCandidate } from "#root/lint-tool-changesets.ts";
import type { ConsumerGateReport } from "#root/consumer-gate.ts";
import {
  landExit,
  landLiveness,
  landSummary,
  type LandReport,
} from "#root/land-verdict.ts";

const pathExists = (path: Parameters<typeof accessPath>[0]) =>
  accessPath(path).then(
    () => true,
    () => false,
  );

type WorkspaceRun = {
  run_id: string;
  ticket: string;
  started_at: string;
  workspace?: string;
  judgment?: { decision: "accept" | "reject" } | null;
};

const AGX_WORKER_LS_TIMEOUT_MS = 60_000;
const AGX_WORKER_LS_TIMEOUT_ENV = "LAND_AGX_LS_TIMEOUT_MS";

const ConsumerGateReportSchema = jsonOf(
  z.looseObject({
    ok: z.boolean(),
    checked: z.number(),
    lines: z.array(z.string()),
  }),
);

export async function runLandConsumerGates(
  root: string,
  changed: readonly string[],
): Promise<Result<ConsumerGateReport, Error>> {
  const gatePath = join(root, "scripts/consumer-gate.ts");
  let gateUrl = pathToFileURL(join(import.meta.dir, "consumer-gate.ts"));
  if (await pathExists(gatePath)) {
    gateUrl = pathToFileURL(gatePath);
  } else if (changed.includes("scripts/consumer-gate.ts")) {
    return Result.err(
      new Error("candidate consumer gate is missing after restore"),
    );
  }
  // A fresh process reloads the entire candidate graph after restore. Bun caches
  // file modules even with a changed URL query, including an inline registry schema.
  const source = `const gate = await import(${JSON.stringify(gateUrl.href)});
if (typeof gate.runConsumerGates !== 'function') throw new Error('invalid candidate consumer gate');
process.stdout.write(JSON.stringify(await gate.runConsumerGates(${JSON.stringify(root)}, ${JSON.stringify(changed)})));`;
  const executed = await Result.tryPromise({
    try: () =>
      runProcess([process.execPath, "--eval", source], {
        cwd: root,
        // Each consumer step has its own declared timeout; allow the whole registry
        // to run serially without imposing the ordinary command's two-minute limit.
        timeout: 3_600_000,
      }),
    catch: (e: unknown) => e,
  });
  if (!executed.isOk())
    return Result.err(new Error(errorMessage(executed.error)));
  if (executed.value.exitCode !== 0)
    return Result.err(
      new Error(
        `candidate consumer gate exit ${executed.value.exitCode}: ${executed.value.stderr.toString().trim()}`,
      ),
    );
  const report = ConsumerGateReportSchema.safeParse(
    executed.value.stdout.toString(),
  );
  return report.success
    ? Result.ok(report.data)
    : Result.err(
        new Error(
          `invalid candidate consumer gate report: ${report.error.message}`,
        ),
      );
}

async function nextAgxRuns(
  root: string,
  workspace: string,
): Promise<Result<WorkspaceRun[], Error>> {
  // agx is installed independently of dotfiles, so its PATH command is authoritative.
  const timeoutSetting = process.env[AGX_WORKER_LS_TIMEOUT_ENV];
  const timeoutMs =
    timeoutSetting === undefined
      ? AGX_WORKER_LS_TIMEOUT_MS
      : Number(timeoutSetting);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    return Result.err(
      new Error(
        `${AGX_WORKER_LS_TIMEOUT_ENV} must be a positive integer number of milliseconds`,
      ),
    );
  const executed = await Result.tryPromise({
    try: () =>
      runProcess(
        ["agx-worker", "ls", "--json", "--workspace", workspace, "--all"],
        {
          cwd: root,
          env: process.env,
          signal: AbortSignal.timeout(timeoutMs),
        },
      ),
    catch: (e: unknown) => e,
  });
  if (!executed.isOk())
    return Result.err(
      new Error(
        `agx-worker could not be started: ${errorMessage(executed.error)}; install it with mise install or mise run deps`,
      ),
    );
  const command = executed.value;
  if (command.timedOut)
    return Result.err(
      new Error(`agx worker ls --json timed out after ${timeoutMs} ms`),
    );
  if (command.exitCode !== 0)
    return Result.err(
      new Error(
        `agx worker ls --json failed with exit code ${command.exitCode}: ${command.stderr.toString().trim()}`,
      ),
    );
  const parsed = jsonOf(
    z.array(
      z.looseObject({
        id: z.string(),
        ticket: z.string(),
        started_at: z
          .string()
          .refine(
            (value) => timestampMilliseconds(value) !== undefined,
            "started_at must be an instant",
          ),
        workspace: z.string(),
        judgment: z
          .looseObject({ decision: z.enum(["accept", "reject"]) })
          .nullable(),
      }),
    ),
  ).safeParse(command.stdout.toString());
  if (!parsed.success)
    return Result.err(
      new Error(
        `agx worker ls --json returned invalid output: ${parsed.error.message}`,
      ),
    );
  return Result.ok(
    parsed.data.map((entry) => ({
      run_id: entry.id,
      ticket: entry.ticket,
      started_at: entry.started_at,
      workspace: entry.workspace,
      judgment: entry.judgment,
    })),
  );
}

async function workspaceRuns(
  workspace: string,
  sourceRoot = resolve(import.meta.dir, ".."),
): Promise<Result<WorkspaceRun[], Error>> {
  const target = await realpath(workspace);
  const next = await nextAgxRuns(sourceRoot, target);
  if (next.isErr()) return next;
  const matchingNextRuns: WorkspaceRun[] = [];
  for (const entry of next.value) {
    const path = entry.workspace;
    if (
      path !== undefined &&
      (await pathExists(path)) &&
      (await realpath(path)) === target
    )
      matchingNextRuns.push(entry);
  }
  return Result.ok(matchingNextRuns);
}

function timestampMilliseconds(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Result.try({
    try: () => Temporal.Instant.from(value).epochMilliseconds,
    catch: errorMessage,
  });
  return parsed.isOk() ? parsed.value : undefined;
}

export type WorkspacePreflightVerdict = {
  ticket: string;
  run_id: string;
  accept: boolean;
};

export function workspacePreflightVerdicts(
  workspace: string,
  sourceRoot = resolve(import.meta.dir, ".."),
): Promise<Result<WorkspacePreflightVerdict[], Error>> {
  return Result.gen(async function* () {
    const runs = yield* await workspaceRuns(workspace, sourceRoot);
    const newestFirst = runs.toSorted((left, right) =>
      Temporal.Instant.compare(right.started_at, left.started_at),
    );
    const tickets = [
      ...new Set(runs.map((workspaceRun) => workspaceRun.ticket)),
    ];
    return Result.ok(
      tickets.flatMap((ticket) => {
        const latestRun = newestFirst.find((entry) => entry.ticket === ticket);
        return latestRun === undefined
          ? []
          : [
              {
                ticket,
                run_id: latestRun.run_id,
                accept: latestRun.judgment?.decision === "accept",
              },
            ];
      }),
    );
  });
}

const emit = (text: string): void => {
  process.stdout.write(`${text}\n`);
};
export async function packageBinProblems(root: string): Promise<string[]> {
  const problems: string[] = [];
  for await (const manifest of new Bun.Glob("**/package.json").scan({
    cwd: root,
    onlyFiles: true,
  })) {
    if (
      ["node_modules/", ".jj/", ".git/", "archives/"].some((prefix) =>
        manifest.startsWith(prefix),
      )
    )
      continue;
    const source = await Result.tryPromise({
      try: async () => readFile(join(root, manifest), "utf8"),
      catch: errorMessage,
    });
    if (source.isErr()) continue;
    const parsed = jsonOf(
      z.looseObject({
        bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
      }),
    ).safeParse(source.value);
    if (!parsed.success || parsed.data.bin === undefined) continue;
    const targets =
      typeof parsed.data.bin === "string"
        ? [parsed.data.bin]
        : Object.values(parsed.data.bin);
    for (const target of targets)
      problems.push(
        ...(await packageBinTargetProblems(root, manifest, target)),
      );
  }
  return problems;
}

async function packageBinTargetProblems(
  root: string,
  manifest: string,
  target: string,
): Promise<string[]> {
  const path = resolve(dirname(join(root, manifest)), target);
  const relative = `${manifest.slice(0, -"package.json".length)}${target}`;
  const info = await Result.tryPromise({
    try: async () => stat(path),
    catch: errorMessage,
  });
  if (info.isErr()) return [`${relative}: target does not exist`];
  const source = await Result.tryPromise({
    try: async () => readFile(path, "utf8"),
    catch: errorMessage,
  });
  if (source.isErr()) return [`${relative}: target cannot be read`];
  const problems: string[] = [];
  if ((info.value.mode & 0o111) === 0)
    problems.push(`${relative}: target is not executable`);
  if (!source.value.startsWith("#!"))
    problems.push(`${relative}: target has no shebang`);
  return problems;
}

async function unresolvedConflictPaths(
  root: string,
  pathList: string[],
): Promise<string[]> {
  const conflicts: string[] = [];
  for (const path of pathList) {
    const file = join(root, path);
    if (!(await pathExists(file))) continue;
    const source = await Result.tryPromise({
      try: async () => readFile(file, "utf8"),
      catch: errorMessage,
    });
    if (source.isErr()) continue;
    if (/^(?:<<<<<<<|%%%%%%%)/mu.test(source.value)) conflicts.push(path);
  }
  return conflicts;
}

const reject = (reason: string) => Result.err(new Error(reason));
const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("FATAL: unknown option --__proto__\n");
    process.exit(2);
  }
};

function run(
  cwd: string,
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Result<string, Error>> {
  return Result.gen(async function* () {
    const signal = AbortSignal.timeout(600_000);
    const child = Bun.spawn(argv, {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal,
      env,
    });
    const [stdout, stderr, code] = yield* await Result.tryPromise({
      try: () =>
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
      catch: (error: unknown) => new Error(errorMessage(error)),
    });
    if (signal.aborted || code !== 0) {
      // Preserve hook refusal lines and the real process exit status, without a shell pipe.
      process.stderr.write(`${stdout}${stderr}`);
      return reject(
        `${argv[0]} exited ${code}${signal.aborted ? " (timeout)" : ""}`,
      );
    }
    if (stderr.includes("Refused to snapshot")) return reject(stderr.trim());
    return Result.ok(stdout);
  });
}

const jj = (cwd: string, argv: string[]) =>
  run(cwd, ["jj", "--no-pager", "--color", "never", ...argv]);
const read = (cwd: string, argv: string[]) =>
  jj(cwd, ["--ignore-working-copy", "--at-operation=@", ...argv]);
// Land already executes the accepted candidate's tasks. Scope mise trust to that owned
// workspace for these subprocesses; a fresh state-directory path has no persisted trust.
const landEnvironment = (root: string): NodeJS.ProcessEnv => ({
  ...process.env,
  MISE_TRUSTED_CONFIG_PATHS: root,
});
const at = async (cwd: string, rev: string, template = "commit_id") =>
  (await read(cwd, ["log", "--no-graph", "-r", rev, "-T", template])).map(
    (text) => text.trim(),
  );

function pushLandCommit(
  root: string,
  commit: string,
): Promise<Result<void, Error>> {
  return Result.gen(async function* () {
    yield* await jj(root, ["git", "fetch", "--remote", "origin"]);
    yield* await jj(root, [
      "bookmark",
      "set",
      "alpha",
      "-r",
      commit,
      "--allow-backwards",
    ]);
    const beforeRebase = yield* await jj(root, [
      "op",
      "log",
      "--no-graph",
      "-n",
      "1",
      "-T",
      "id",
    ]);
    yield* await jj(root, ["rebase", "-b", "alpha", "-d", "alpha@origin"]);
    if ((yield* await at(root, "alpha", "conflict")) !== "false") {
      const conflicts = yield* await jj(root, [
        "resolve",
        "--list",
        "-r",
        "alpha",
      ]);
      const conflictPaths = conflicts
        .split("\n")
        .map((line) => line.replace(/\s+\d+-sided conflict$/u, "").trim())
        .filter((line) => line !== "");
      const restored = await jj(root, [
        "op",
        "restore",
        beforeRebase.trim(),
        "--what",
        "repo",
      ]);
      if (restored.isErr())
        return reject(
          `push rebase conflicted on ${JSON.stringify(conflictPaths)}; restoring the workspace also failed: ${errorMessage(restored.error)}`,
        );
      return reject(
        `push rebase conflicted on ${JSON.stringify(conflictPaths)}; workspace restored to its pre-rebase state`,
      );
    }
    yield* await jj(root, [
      "git",
      "push",
      "--bookmark",
      "alpha",
      "--remote",
      "origin",
    ]);
    return Result.ok(undefined);
  });
}

function followMainCheckout(
  root: string,
): Promise<Result<{ conflictPaths: string[]; live: boolean }, Error>> {
  return Result.gen(async function* () {
    // Other workspaces share the jj store and may have advanced its operation while
    // land was committing or pushing. Refresh this workspace before rebasing it.
    yield* await jj(root, ["workspace", "update-stale"]);
    yield* await jj(root, ["rebase", "-r", "@", "-o", "alpha"]);
    if ((yield* await at(root, "@", "conflict")) !== "false") {
      const conflicts = yield* await jj(root, ["resolve", "--list", "-r", "@"]);
      const conflictPaths = conflicts
        .split("\n")
        .map((line) => line.replace(/\s+\d+-sided conflict$/u, "").trim())
        .filter((line) => line !== "");
      return Result.ok({ conflictPaths, live: false });
    }
    const [parent, alpha] = yield* Result.all(
      await Promise.all([at(root, "@-"), at(root, "alpha")]),
    );
    if (parent !== alpha)
      return reject(
        `main checkout parent ${parent} does not follow alpha ${alpha}`,
      );
    yield* await run(
      root,
      [process.env["LAND_MISE"] ?? "mise", "run", "hook:post-merge"],
      landEnvironment(root),
    );
    return Result.ok({ conflictPaths: [], live: true });
  });
}

// jj 0.47+ marks the current workspace as `name (current): path ...`; the marker is not part of the name.
export function parseWorkspaceList(
  output: string,
  root: string,
): { name: string; path: string }[] {
  return output
    .split("\n")
    .flatMap((line) => {
      const match =
        /^([^:]+?)(?: \(current\))?: (.+?) [a-z0-9]{8,} [0-9a-f]{8,} /u.exec(
          line,
        );
      if (match?.[1] === undefined || match[2] === undefined) return [];
      return [{ name: match[1].trim(), path: resolve(root, match[2]) }];
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

async function resolveWorkspace(
  root: string,
  requested: string,
): Promise<{ name?: string; path?: string; knownNames: string[] }> {
  const listed = await read(root, ["workspace", "list"]);
  if (listed.isErr()) return { knownNames: [] };
  const entries = parseWorkspaceList(listed.value, root);
  const names = entries.map(({ name }) => name);
  const roots = new Map(entries.map(({ name, path }) => [name, path]));
  const aliasedName = requested.startsWith("dotfiles-arm-")
    ? requested.slice("dotfiles-arm-".length)
    : requested;
  const requestedName = roots.has(requested) ? requested : aliasedName;
  const namedRoot = roots.get(requestedName);
  if (namedRoot !== undefined)
    return { name: requestedName, path: namedRoot, knownNames: names };

  const candidatePath = resolve(requested);
  if (!(await pathExists(candidatePath))) return { knownNames: names };
  const candidateRoot = await read(candidatePath, ["workspace", "root"]);
  if (candidateRoot.isErr()) return { knownNames: names };
  const candidate = await realpath(candidateRoot.value.trim());
  for (const entry of entries) {
    if ((await realpath(entry.path)) === candidate)
      return { name: entry.name, path: entry.path, knownNames: names };
  }
  return { knownNames: names };
}

function packageBinMap(text: string): unknown {
  const parsed = jsonOf(z.record(z.string(), z.unknown())).safeParse(text);
  return parsed.success
    ? parsed.data["bin"]
    : Symbol.for("invalid-package-json");
}

function packageBinNames(text: string | undefined): string[] {
  if (text === undefined) return [];
  const parsed = jsonOf(
    z.looseObject({
      name: z.string().optional(),
      bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
    }),
  ).safeParse(text);
  if (!parsed.success || parsed.data.bin === undefined) return [];
  if (typeof parsed.data.bin !== "string") return Object.keys(parsed.data.bin);
  const name = parsed.data.name?.split("/").at(-1);
  return name === undefined ? [] : [name];
}

function removalSearchPattern(name: string): string {
  const escaped = name.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (name === "jev")
    return `(^|[^[:alnum:]_])agx[[:space:]]+${escaped}([^[:alnum:]_-]|$)|["']agx["'][[:space:]]*,[[:space:]]*["']${escaped}["']`;
  return `(^|[[:space:]"'\u0060])${escaped}($|[[:space:]"'\u0060])`;
}

async function searchRemovalCallers(
  search: string,
  repo: string,
  name: string,
): Promise<Result<string[], Error>> {
  const result = await runProcess(
    [search, "regex", "--project", repo, "--query", removalSearchPattern(name)],
    { cwd: repo, timeout: 30_000 },
  );
  if (result.exitCode === 1) return Result.ok([]);
  if (result.exitCode !== 0)
    return Result.err(
      new Error(
        `repo-retrieve caller search failed for ${name} in ${repo} (exit ${result.exitCode}): ${result.stderr.toString().trim()}`,
      ),
    );
  return Result.ok(
    result.stdout
      .toString()
      .split("\n")
      .flatMap((line) => {
        const match = line.match(/^(.+):(\d+):/u);
        return match?.[1] === undefined || match[2] === undefined
          ? []
          : [`${repo}/${match[1].replace(/^\.\//u, "")}:${match[2]} (${name})`];
      }),
  );
}

export async function removedCommandCallers(
  names: readonly string[],
  commitMessage: string,
  home = process.env["HOME"] ?? "",
  workspace = join(home, "Workspace"),
): Promise<Result<string[], Error>> {
  const pending = names.filter(
    (name) => !commitMessage.includes(`callers-cleared: ${name}`),
  );
  if (pending.length === 0) return Result.ok([]);
  const search = Bun.which("repo-retrieve");
  if (search === null)
    return Result.err(
      new Error("repo-retrieve is required for removal caller checks"),
    );
  const callers = new Set<string>();
  const searches = (await registeredRepos(home, workspace)).flatMap((repo) =>
    pending.map((name) => ({ repo, name })),
  );
  for (const { repo, name } of searches) {
    const result = await searchRemovalCallers(search, repo, name);
    if (result.isErr()) return Result.err(result.error);
    for (const caller of result.value) callers.add(caller);
  }
  return Result.ok([...callers].toSorted());
}

function removedNames<T>(before: readonly T[], after: readonly T[]): T[] {
  const retained = new Set(after);
  return before.filter((name) => !retained.has(name));
}

function landRemovedCommands(
  root: string,
  changedPaths: readonly string[],
  before: string,
  after: string,
): Promise<Result<string[], Error>> {
  return Result.gen(async function* () {
    const beforePaths = new Set(
      (yield* await jj(root, ["file", "list", "-r", before])).split("\n"),
    );
    const afterPaths = new Set(
      (yield* await jj(root, ["file", "list", "-r", after])).split("\n"),
    );
    const removals = new Set<string>();
    for (const path of changedPaths) {
      if (!path.endsWith("package.json")) continue;
      const oldFile = beforePaths.has(path)
        ? yield* await jj(root, ["file", "show", "-r", before, path])
        : undefined;
      const newFile = afterPaths.has(path)
        ? yield* await jj(root, ["file", "show", "-r", after, path])
        : undefined;
      const removed = removedNames(
        packageBinNames(oldFile),
        packageBinNames(newFile),
      );
      for (const name of removed) removals.add(name);
    }
    return Result.ok([...removals].toSorted());
  });
}

function packageBinMapDiffers(
  oldFile: string | undefined,
  newFile: string | undefined,
): boolean {
  const oldBin = oldFile === undefined ? undefined : packageBinMap(oldFile);
  const newBin = newFile === undefined ? undefined : packageBinMap(newFile);
  return !Bun.deepEquals(oldBin, newBin);
}

function landDeployChanges(
  root: string,
  changedPaths: readonly string[],
  before: string,
  after: string,
): Promise<
  Result<
    { changedBinMaps: string[]; changedEnvironmentDropins: string[] },
    Error
  >
> {
  return Result.gen(async function* () {
    const beforePaths = new Set(
      (yield* await jj(root, ["file", "list", "-r", before])).split("\n"),
    );
    const afterPaths = new Set(
      (yield* await jj(root, ["file", "list", "-r", after])).split("\n"),
    );
    const changedBinMaps: string[] = [];
    const changedEnvironmentDropins: string[] = [];
    for (const path of changedPaths) {
      const packageManifest = path.endsWith("package.json");
      const environmentDropin = path.startsWith("config/zsh/environment.d/");
      if (!packageManifest && !environmentDropin) continue;
      const existedBefore = beforePaths.has(path);
      const existsAfter = afterPaths.has(path);
      if (environmentDropin && existedBefore !== existsAfter) {
        changedEnvironmentDropins.push(path);
        continue;
      }
      if (!packageManifest) continue;
      const oldFile = existedBefore
        ? yield* await jj(root, ["file", "show", "-r", before, path])
        : undefined;
      const newFile = existsAfter
        ? yield* await jj(root, ["file", "show", "-r", after, path])
        : undefined;
      if (packageManifest && packageBinMapDiffers(oldFile, newFile))
        changedBinMaps.push(path);
    }
    return Result.ok({ changedBinMaps, changedEnvironmentDropins });
  });
}

function paths(
  cwd: string,
  from: string,
  to: string,
): Promise<Result<string[], Error>> {
  return Result.gen(async function* () {
    // TreeDiffEntry.source/target retain BOTH sides of renames, including embedded newlines.
    const raw = yield* await read(cwd, [
      "diff",
      "--from",
      from,
      "--to",
      to,
      "-T",
      'source.path() ++ "\\0" ++ target.path() ++ "\\0"',
    ]);
    const result = [
      ...new Set(raw.split("\0").filter((path) => path !== "")),
    ].toSorted();
    if (!result.every((path) => validPath(path)))
      return reject("diff contains invalid repository paths");
    return Result.ok(result);
  });
}

const previewFilter = (src: string) => basename(src) !== "node_modules";

async function previewCopies(
  primary: string,
  worker: string,
  lander: string,
  tmp: string,
): Promise<{ main: string; worker: string; lander: string }> {
  const copyMain = join(tmp, "main");
  const copyWorker = join(tmp, "worker");
  const copyLander = join(tmp, "lander");
  // Copy repository metadata, never another session's main working tree.
  await mkdir(copyMain);
  for (const entry of [".jj", ".git"])
    await cp(join(primary, entry), join(copyMain, entry), { recursive: true });
  await cp(worker, copyWorker, {
    recursive: true,
    filter: previewFilter,
    verbatimSymlinks: true,
  });
  // Colocated stores may use an absolute Git target. Keep every preview write in the copy.
  await writeFile(
    join(copyMain, ".jj", "repo", "store", "git_target"),
    join(copyMain, ".git"),
  );
  await writeFile(
    join(copyWorker, ".jj", "repo"),
    join(copyMain, ".jj", "repo"),
  );
  if (await pathExists(lander)) {
    await cp(lander, copyLander, {
      recursive: true,
      filter: previewFilter,
      verbatimSymlinks: true,
    });
    await writeFile(
      join(copyLander, ".jj", "repo"),
      join(copyMain, ".jj", "repo"),
    );
  }
  return { main: copyMain, worker: copyWorker, lander: copyLander };
}

// A stable workspace under the same per-repository lock/state namespace. Only land writes it.
// Refuse foreign edits BEFORE resetting to alpha, rebasing, formatting or committing anything.
function prepareLander(
  source: string,
  root: string,
  name: string,
): Promise<Result<string, Error>> {
  return Result.gen(async function* () {
    const workspaces = yield* await jj(source, ["workspace", "list"]);
    const registered = workspaces
      .split("\n")
      .some((line) => line.trimStart().startsWith(`${name}:`));
    // The land tree is disposable state: a cleaner may remove its files while jj and git still
    // list it. A directory without its `.jj`, or a registration without a directory, is rebuilt.
    const intact = await pathExists(join(root, ".jj"));
    if ((await pathExists(root)) && !(registered && intact))
      yield* await run(source, ["rip", root]);
    if (!(await pathExists(root))) {
      if (registered) yield* await jj(source, ["workspace", "forget", name]);
      // A colocated jj workspace is a git worktree; drop the entry of the removed directory.
      yield* await run(source, ["git", "worktree", "prune"]);
      yield* await jj(source, [
        "workspace",
        "add",
        "--name",
        name,
        "-r",
        "alpha",
        root,
      ]);
    }
    yield* await jj(root, ["status"]);
    // The ignore rule `**/node_modules/` matches directories only, so the dependency symlink
    // this function installs below is the one path jj snapshots despite being ignored output.
    const installed =
      (
        await lstat(join(root, "node_modules")).catch(() => null)
      )?.isSymbolicLink() === true;
    const dirty = (yield* await paths(root, "@-", "@")).filter(
      (path) => !(installed && path === "node_modules"),
    );
    if (dirty.length > 0)
      return reject(`dirty land tree: ${JSON.stringify(dirty)}`);
    if ((yield* await at(root, "@", "conflict")) !== "false")
      return reject("land tree has conflicts");
    const alpha = yield* await at(root, "alpha");
    yield* await jj(root, ["new", alpha]);
    yield* await linkLanderModules(root);
    return Result.ok(alpha);
  });
}

// Dependencies are installation state, not candidate source. The lander root's node_modules must
// be the running tool's installed packages, reached without running deps (which also changes
// global command links). Any other node_modules (a real tree left by the deps stage of an earlier
// land, or a link elsewhere) is removed through rip before the link is made, so gates never reuse
// packages that predate this candidate's lock file. Idempotent: a correct link is left alone.
export function linkLanderModules(root: string): Promise<Result<void, Error>> {
  return Result.gen(async function* () {
    const link = join(root, "node_modules");
    const modules = resolve(import.meta.dir, "../node_modules");
    const current = await lstat(link).catch(() => null);
    const correct =
      current?.isSymbolicLink() === true && (await readlink(link)) === modules;
    if (current !== null && !correct) {
      // Rename within the lander's state dir first, so the stale tree is out of the way even if
      // rip is interrupted; rip then makes the removal recoverable through the graveyard.
      const aside = join(dirname(root), `node_modules.stale-${randomUUID()}`);
      await rename(link, aside);
      yield* await run(root, ["rip", aside]);
    }
    if (
      (await pathExists(join(root, "package.json"))) &&
      (await pathExists(modules)) &&
      (await lstat(link).catch(() => null)) === null
    )
      await symlink(modules, link, "dir");
    return Result.ok(undefined);
  });
}

function format(root: string, changed: string[]): Promise<Result<void, Error>> {
  return Result.gen(async function* () {
    // Skip deletions, directories and symlinks: formatting a symlink could write outside the set.
    const existing: string[] = [];
    for (const path of changed) {
      if (
        (await pathExists(join(root, path))) &&
        (await lstat(join(root, path))).isFile()
      )
        existing.push(path);
    }
    const groups = [
      { extensions: [".ts"], command: ["bunx", "--bun", "oxfmt"] },
      { extensions: [".md"], command: ["rumdl", "fmt"] },
      {
        // shfmt's Bash parser cannot parse zsh parameter expansions; lint:sh uses zsh -n there.
        extensions: [".sh", ".bash"],
        command: [
          "shfmt",
          "-w",
          "-ln",
          "bash",
          "-i",
          "2",
          "-ci",
          "-sr",
          "-bn",
          "-s",
        ],
      },
    ];
    for (const group of groups) {
      const selected = existing.filter((path) =>
        group.extensions.includes(extname(path)),
      );
      // ./ forces a leading dash filename to be a path for every formatter.
      if (selected.length > 0)
        yield* await run(
          root,
          [...group.command, ...selected.map((path) => `./${path}`)],
          landEnvironment(root),
        );
    }
    return Result.ok(undefined);
  });
}

async function mainCheckout(root: string): Promise<string> {
  const repoEntry = join(root, ".jj", "repo");
  const repo = (await lstat(repoEntry)).isFile()
    ? await realpath(
        resolve(dirname(repoEntry), (await readFile(repoEntry, "utf8")).trim()),
      )
    : await realpath(repoEntry);
  return dirname(dirname(repo));
}

async function main(
  argv = Bun.argv.slice(2),
  queueLockHeld = false,
  onReport?: (report: LandReport) => void,
): Promise<number> {
  const parsed = cli(
    {
      name: "land",
      strictFlags: true,
      ignoreArgv: rejectPrototypeFlag,
      parameters: ["[workspace-name]"],
      flags: {
        enqueue: {
          type: String,
          description:
            "Append a workspace to the serial land queue; requires -m.",
        },
        runQueue: {
          type: Boolean,
          default: false,
          description: "Drain queued work, waiting for the land lock.",
        },
        queueStatus: {
          type: Boolean,
          default: false,
          description: "Print the queue journal and lock owners as JSON.",
        },
        review: {
          type: String,
          description:
            "Independent agx worker run ID reviewing this acceptance.",
        },
        message: {
          type: String,
          alias: "m",
          description: "Commit message for the landed workspace.",
        },
        dryRun: {
          type: Boolean,
          default: false,
          description:
            "Preview the landing and host results without committing or deploying.",
        },
      },
    },
    undefined,
    argv,
  );
  const migration = await landStateReady();
  if (migration !== undefined) {
    emit(`[land] FAIL ${migration.message}`);
    return 2;
  }
  const queueModes = [
    parsed.flags.enqueue !== undefined,
    parsed.flags.runQueue,
    parsed.flags.queueStatus,
  ].filter(Boolean).length;
  if (queueModes > 0) {
    const invalid =
      queueModes !== 1 ||
      parsed._.length > 0 ||
      parsed.flags.dryRun ||
      (parsed.flags.enqueue === undefined &&
        (parsed.flags.message !== undefined ||
          parsed.flags.review !== undefined));
    if (invalid) {
      emit(
        "[land] queue: FAIL select exactly one queue mode; positional workspace and --dry-run are not allowed",
      );
      return 2;
    }
    const root = await read(process.cwd(), ["workspace", "root"]);
    if (root.isErr()) {
      emit(`[land] queue: FAIL ${errorMessage(root.error)}`);
      return 2;
    }
    const mainRoot = await mainCheckout(root.value.trim());
    const queued = await Result.tryPromise({
      try: async () => {
        if (parsed.flags.queueStatus) return (await queueStatus(mainRoot)) ?? 0;
        if (parsed.flags.enqueue !== undefined) {
          if ((parsed.flags.message?.trim() ?? "") === "")
            return new Error("--enqueue requires -m <message>");
          const result = await enqueue(mainRoot, {
            ws: parsed.flags.enqueue,
            msg: parsed.flags.message ?? "",
            ...(parsed.flags.review === undefined
              ? {}
              : { review: parsed.flags.review }),
          });
          return result instanceof Error ? result : 0;
        }
        return runQueue(mainRoot, async (item) => {
          let report: LandReport | undefined;
          const exit = await main(
            [
              item.ws,
              "-m",
              item.msg,
              ...(item.review === undefined ? [] : ["--review", item.review]),
            ],
            true,
            (value) => {
              report = value;
            },
          );
          return { exit, ...(report === undefined ? {} : { report }) };
        });
      },
      catch: (e: unknown) => e,
    });
    const result = queued.isOk()
      ? queued.value
      : new Error(errorMessage(queued.error));
    if (result instanceof Error) {
      emit(`[land] queue: FAIL ${result.message}`);
      return 2;
    }
    return result;
  }
  let stage = "preflight";
  let commit: string | undefined;
  let tmp: string | undefined;
  let landedRoot: string | undefined;
  let restoredPaths: string[] = [];
  const report: LandReport = { commit: "pending", push: "pending" };
  let releaseLand: (() => void | Promise<void>) | undefined;
  await using _landLock = {
    [Symbol.asyncDispose]: async () => {
      if (releaseLand !== undefined) await Promise.try(releaseLand);
    },
  };
  const captured = await Result.tryPromise({
    try: () =>
      Result.gen(async function* () {
        await using _tmp = {
          [Symbol.asyncDispose]: async () => {
            if (tmp !== undefined)
              await rm(tmp, { recursive: true, force: true });
          },
        };
        if (
          parsed._.length !== 1 ||
          (parsed.flags.message?.trim() ?? "") === ""
        )
          return reject("one workspace and -m <message> are required");
        if (parsed.flags.review?.trim() === "")
          return reject("--review requires a non-empty agx worker run ID");
        const root = (yield* await read(process.cwd(), [
          "workspace",
          "root",
        ])).trim();
        const mainRoot = await mainCheckout(root);
        const release = queueLockHeld ? () => {} : await landLock(mainRoot);
        if (release instanceof Error) return reject(release.message);
        releaseLand = release;
        const state = landStateDir(mainRoot);
        let landerRoot = join(state, "workspace");
        const landerName = `land-owned-${basename(state)}`;
        const requestedWorkspace = parsed._[0] ?? "";
        const workspace = await resolveWorkspace(root, requestedWorkspace);
        if (workspace.path === undefined || workspace.name === undefined) {
          const knownNames = workspace.knownNames;
          const namesMessage =
            knownNames.length === 0 ? "(none)" : knownNames.join(", ");
          return reject(
            `unknown workspace ${JSON.stringify(requestedWorkspace)}; known workspaces: ${namesMessage}`,
          );
        }
        const workspaceName = workspace.name;
        let workerRoot = workspace.path;
        emit(`[land] workspace: ok ${workspaceName}`);
        if (
          workerRoot === mainRoot ||
          workerRoot === landerRoot ||
          !(await pathExists(workerRoot))
        )
          return reject(
            "worker workspace must exist and differ from the main checkout",
          );
        const binProblems = await packageBinProblems(workerRoot);
        if (binProblems.length > 0)
          return reject(`package bin check failed: ${binProblems.join("; ")}`);
        tmp = parsed.flags.dryRun
          ? await mkdtemp(join(tmpdir(), "land-preview-"))
          : undefined;
        if (tmp !== undefined) {
          const copies = await previewCopies(
            mainRoot,
            workerRoot,
            landerRoot,
            tmp,
          );
          workerRoot = copies.worker;
          landerRoot = copies.lander;
        }
        const alpha = yield* await prepareLander(
          workerRoot,
          landerRoot,
          landerName,
        );
        landedRoot = parsed.flags.dryRun ? undefined : landerRoot;
        const verdicts = parsed.flags.dryRun
          ? []
          : yield* await workspacePreflightVerdicts(workerRoot);
        for (const { ticket, run_id, accept } of verdicts) {
          if (!accept) {
            return reject(
              `ticket ${ticket} has no current accept judgment; inspect \`agx worker ls --json\`, then judge run \`${run_id}\` ` +
                (parsed.flags.review === undefined
                  ? `with \`agx worker judge ${run_id} accept --note "<reason>"\``
                  : `with \`agx worker judge ${run_id} accept --note "independent review ${parsed.flags.review}"\``),
            );
          }
        }
        if (!parsed.flags.dryRun)
          emit(
            `[land] judgment: ok ${verdicts.length} accepted ticket lineage(s)`,
          );
        yield* await jj(workerRoot, ["status"]);
        const commitsAboveAlpha = yield* (
          await at(workerRoot, "alpha..@", 'commit_id ++ "\\n"')
        ).map((commits) =>
          commits === "" ? 0 : commits.split("\n").filter(Boolean).length,
        );
        if (commitsAboveAlpha !== 1)
          return reject(
            `workspace has ${commitsAboveAlpha} commits above alpha; squash them into one (jj squash) and retry`,
          );
        if ((yield* await at(workerRoot, "@", "conflict")) !== "false")
          return reject("workspace change has conflicts");
        const initial = yield* await paths(workerRoot, "@-", "@");
        if (initial.length === 0) return reject("workspace change is empty");
        emit(
          "[land] preflight: ok land tree is clean; workspace is non-empty and conflict-free",
        );
        stage = "rebase";
        yield* await jj(workerRoot, ["rebase", "-r", "@", "-o", alpha]);
        if ((yield* await at(workerRoot, "@", "conflict")) !== "false") {
          const conflictPaths = await unresolvedConflictPaths(
            workerRoot,
            initial,
          );
          return reject(
            `rebase introduced conflicts: ${JSON.stringify(conflictPaths)}`,
          );
        }
        emit(
          `[land] rebase: ok ${parsed.flags.dryRun ? "preview " : ""}onto alpha`,
        );
        stage = "paths";
        let changed = yield* await paths(workerRoot, alpha, "@");
        if (changed.length === 0)
          return reject("workspace change is empty after rebase");
        const removedCommands = yield* await landRemovedCommands(
          landerRoot,
          changed,
          alpha,
          "@",
        );
        if (removedCommands.length > 0) {
          const callers = await removedCommandCallers(
            removedCommands,
            parsed.flags.message ?? "",
          );
          if (callers.isErr()) return reject(errorMessage(callers.error));
          if (callers.value.length > 0)
            return reject(
              `removed command callers remain; clear them or add ${removedCommands.map((name) => `\`callers-cleared: ${name}\``).join(", ")}: ${callers.value.join(", ")}`,
            );
        }
        const basePaths = new Set(
          (yield* await jj(landerRoot, [
            "file",
            "list",
            "-r",
            alpha,
            "-T",
            'path ++ "\\0"',
          ]))
            .split("\0")
            .filter((path) => path !== ""),
        );
        emit(`[land] paths: ok ${JSON.stringify(changed)}`);
        stage = "restore";
        const rev = yield* await at(workerRoot, "@");
        if (!parsed.flags.dryRun) restoredPaths = changed;
        if (!parsed.flags.dryRun)
          yield* await jj(landerRoot, [
            "restore",
            "--from",
            rev,
            "--",
            ...filesets(changed),
          ]);
        emit(
          `[land] restore: ok ${parsed.flags.dryRun ? "would restore" : "restored"} ${changed.length} paths`,
        );
        if (!parsed.flags.dryRun) {
          stage = "changesets";
          const releaseDate = Temporal.Now.plainDateISO().toString();
          await recordLandReleaseCandidate(landerRoot, alpha, rev, releaseDate);
          const appliedChangesets = await applyToolChangesets(
            landerRoot,
            releaseDate,
          );
          if (appliedChangesets.isErr())
            return reject(errorMessage(appliedChangesets.error));
          const landedChangesets = appliedChangesets.value;
          changed = [
            ...new Set([
              ...changed.filter(
                (path) =>
                  !landedChangesets.consumedChangesets.includes(path) ||
                  basePaths.has(path),
              ),
              ...landedChangesets.releaseFiles,
              ...landedChangesets.consumedChangesets.filter((path) =>
                basePaths.has(path),
              ),
            ]),
          ].toSorted();
          restoredPaths = changed;
          for (const toolRelease of landedChangesets.releases)
            emit(
              `[land] release: ${toolRelease.tool} ${toolRelease.version} (${toolRelease.entries} changeset entries)`,
            );
        }
        stage = "format";
        if (!parsed.flags.dryRun) yield* await format(landerRoot, changed);
        emit(
          `[land] format: ok ${parsed.flags.dryRun ? "would format existing paths" : "formatted existing paths"}`,
        );
        if (
          !parsed.flags.dryRun &&
          changed.some((path) =>
            ["package.json", "bun.lock"].includes(basename(path)),
          )
        ) {
          stage = "deps";
          const started = performance.now();
          const modules = join(landerRoot, "node_modules");
          if (
            (await lstat(modules).catch(() => null))?.isSymbolicLink() === true
          )
            await unlink(modules);
          // Match the frozen install in mise run deps without its machine-wide bun link.
          const installed = await run(
            landerRoot,
            [
              process.env["LAND_MISE"] ?? "mise",
              "exec",
              "--",
              "bun",
              "install",
              "--frozen-lockfile",
            ],
            landEnvironment(landerRoot),
          );
          const elapsed = Math.round(performance.now() - started);
          emit(
            `[land] deps: ${installed.isOk() ? "ok" : "failed"} (${elapsed} ms)`,
          );
          if (installed.isErr()) return installed;
        }
        stage = "commit";
        if (!parsed.flags.dryRun) {
          const sharedConsumersResult = await runLandConsumerGates(
            landerRoot,
            changed,
          );
          if (sharedConsumersResult.isErr())
            return reject(errorMessage(sharedConsumersResult.error));
          const sharedConsumers = sharedConsumersResult.value;
          for (const line of sharedConsumers.lines)
            emit(`[land] consumers: ${line}`);
          if (!sharedConsumers.ok)
            return reject("consumer commit gate refused landing");
          const before = yield* await at(landerRoot, "@-");
          const committed = await run(
            landerRoot,
            [
              process.env["LAND_MISE"] ?? "mise",
              "run",
              "commit",
              "--",
              "-m",
              parsed.flags.message ?? "",
              "--",
              ...changed,
            ],
            landEnvironment(landerRoot),
          );
          const after = await at(landerRoot, "@-");
          if (after.isOk() && after.value !== before) commit = after.value;
          if (commit !== undefined) {
            report.commit = "ok";
            emit(`[land] commit: ok ${commit}`);
            stage = "push";
          }
          const failedCommitUnchanged =
            committed.isErr() && after.isOk() && after.value === before;
          if (failedCommitUnchanged)
            yield* await jj(landerRoot, [
              "restore",
              "--from",
              alpha,
              "--",
              ...filesets(changed),
            ]);
          if (committed.isErr()) return committed;
          if (after.isErr()) return after;
          commit = after.value;
        }
        report.commit = "ok";
        if (parsed.flags.dryRun) emit("[land] commit: ok preview gated commit");
        if (!parsed.flags.dryRun) {
          stage = "push";
          yield* await pushLandCommit(landerRoot, commit ?? "@-");
        }
        report.push = "ok";
        emit(`[land] push: ok ${parsed.flags.dryRun ? "preview" : commit}`);
        if (!parsed.flags.dryRun) {
          const deployChanges = yield* await landDeployChanges(
            landerRoot,
            changed,
            alpha,
            commit ?? "alpha",
          );
          stage = "main checkout";
          const mainFollow = yield* await followMainCheckout(mainRoot);
          if (mainFollow.live) {
            emit("[land] main checkout: ok follows alpha");
          } else {
            emit(
              `[land] main checkout: NOT LIVE rebase conflicted on ${JSON.stringify(mainFollow.conflictPaths)}`,
            );
          }
          const liveness = landLiveness(
            changed,
            deployChanges.changedBinMaps,
            deployChanges.changedEnvironmentDropins,
          );
          report.live = mainFollow.live && liveness.live;
          if (!liveness.live)
            emit(
              `[land] NOT LIVE until: mise run deploy (changed: ${liveness.deployPaths.join(", ")})`,
            );
          stage = "workspace";
          yield* await jj(landerRoot, ["workspace", "forget", workspaceName]);
          await rm(workerRoot, { recursive: true, force: true });
          emit(`[land] workspace: removed ${workspaceName}`);
        }
        return Result.ok(undefined);
      }),
    catch: (e: unknown) => e,
  });
  if (landedRoot !== undefined)
    await rm(join(landedRoot, ".jj", "land-release.json"), { force: true });
  // The deps stage may have left a real node_modules for this land's gates; restore the link form
  // so the next land starts from the symlink (its prepareLander also replaces any stale tree).
  if (landedRoot !== undefined) {
    const relinked = await linkLanderModules(landedRoot);
    if (relinked.isErr())
      emit(`[land] modules: ${errorMessage(relinked.error)}`);
  }
  const result = captured.isOk()
    ? captured.value
    : reject(errorMessage(captured.error));
  if (result.isErr())
    emit(`[land] ${stage}: FAIL ${errorMessage(result.error)}`);
  if (result.isErr()) {
    report.failure = errorMessage(result.error);
    if (stage === "commit") report.commit = "failed";
    if (stage === "push") report.push = "failed";
  }
  // Push is the irreversible boundary: post-push bookkeeping cannot roll back a
  // commit already published to origin.
  if (
    result.isErr() &&
    report.push !== "ok" &&
    landedRoot !== undefined &&
    restoredPaths.length > 0
  ) {
    const cleaned = await jj(landedRoot, [
      "restore",
      "--from",
      "@-",
      "--",
      ...filesets(restoredPaths),
    ]);
    emit(
      cleaned.isOk()
        ? `[land] rollback: restored ${restoredPaths.length} path(s) to the pre-land checkout`
        : `[land] rollback: FAIL ${errorMessage(cleaned.error)}`,
    );
  }
  onReport?.(report);
  emit(`[land] ${landSummary(report, commit)}`);
  return landExit(report);
}

if (import.meta.main)
  process.exitCode = await main().catch((error: unknown) => {
    process.stderr.write(`FATAL: ${errorMessage(error)}\n`);
    return 2;
  });

// Drain both pipes while waiting for the bounded subprocess.
async function runProcess(
  argv: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    signal?: AbortSignal;
    stdin?: "ignore";
    stdout?: "pipe";
    stderr?: "pipe";
  } = {},
) {
  const child = Bun.spawn(argv, {
    ...options,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeout ?? 120_000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited.then((code) => ({
      code,
      timedOut: options.signal?.aborted ?? false,
    })),
  ]);
  return {
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
    exitCode: exit.code,
    timedOut: exit.timedOut,
  };
}
