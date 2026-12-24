#!/usr/bin/env bun
// Agent/human CLI: declare the search shape, then route to ccc, rg, or Serena.
//
// Contract:
//   concept/battery -> ccc search (indexing is explicit via rr index; battery requires >=3 paraphrases)
//   literal         -> rg --fixed-strings
//   exhaustive      -> rg regex enumeration
//   files           -> rg --files
//   structural      -> ccc grep
//   symbol          -> exit 2 with a Serena route
//   definition      -> "does something that does X already exist?" — a catalog of definitions
//                      (functions, types) searched by meaning and reranked; a few cards, or
//                      NO_DEFINITION. Owned by definitions.ts.
//   index           -> `ccc index`, then record the freshness watermark on success -- the ONLY
//                      writer of that watermark. There used to be a second, faster `stamp`
//                      command that recorded the watermark without reindexing; it was deleted
//                      because its freshness claim could not be verified --
//                      `GIT_COMMITTER_DATE`/`git commit --date=` defeated its plausibility check
//                      with no race and no exotic tooling (see this file's git history for the
//                      commit that removed it). A leftover `source: "stamp"` watermark on disk
//                      from before the deletion is never trusted (see checkIndexFreshness):
//                      re-run `repo-retrieve index`.
//
// INDEX FRESHNESS (concept/battery only) — the watermark, the NO_INDEX gate, and the no-HEAD
// rule — lives in ccc-index.ts, next to the `index` action that is the watermark's only writer.
//
// The rg routes read the working tree directly and are correctly current always — re-verified
// live 2026-09-04 (a brand-new file with a unique marker was found by `literal` immediately).
//
// Structural (ccc grep) can miss changes newer than its index and is therefore gated by
// the same watermark freshness check as semantic search and definition retrieval.
//
// Exit: 0 success, 1 no rg/ccc-search matches or Cleye ordinary-unknown refusal, 2 other
// usage/environment failure, 3 stale/missing/corrupt/unrecorded index watermark (NO_INDEX) and an
// absent answer from an index behind HEAD (UNVERIFIED), 75 ccc
// index still building (daemon reports [indexing]; wait and retry), 124 index progress stalled.
// Children receive argv directly; no query or path is evaluated by a shell.
//
// TRUST LAW (governs every exit path below): a tool must never report a stronger conclusion than
// it earned. "I checked and it is stale/unrecorded" (NO_INDEX, exit 3) and "I checked and it is
// fine" (PASS, exit 0) are the only two terminal answers about freshness -- there is no third
// "warn and proceed anyway" branch anywhere in this file, and PASS is the only one of the two that
// is ever allowed to appear on stdout. A caller that reads only stdout+exit code (the documented
// calling convention -- see repo-retrieve.test.ts and driving-cocoindex) can therefore never mistake
// an unearned pass for an earned one.

import { failedAs, type RrFailure } from "#src/failures.ts";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { cli as cleyeCli, command } from "cleye";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { cccSearchPath } from "#src/ccc-search-path.ts";
import {
  adaptivePathSearch,
  parseKnnResponse,
  renderKnnRows,
} from "#src/knn-path-search.ts";
import {
  parseDaemonStatus,
  type DaemonStatus,
} from "#src/ccc-daemon-status.ts";
import { declaredDbEnv, MAPPING_ENV } from "#src/ccc-db-dir.ts";
import {
  catchUpIndex,
  workElapsedMs,
  citationToken,
  headLabel,
  lastReindexFailure,
  requestAutoReindex,
  resolveRegisteredProject,
  runIndexInit,
  runIndexStatus,
  runIndexWrapper,
  runningIndexPid,
  type LaggingIndex,
  type Watermark,
} from "#src/ccc-index.ts";
import { requireExecutable, runChild, runChildCaptured } from "#src/child.ts";
import {
  findDefinitions,
  refreshCatalog,
  renderCards,
  CatalogFailed,
} from "#src/definitions.ts";
import pkg from "#root/package.json" with { type: "json" };

export class UsageRefused extends TaggedError("UsageRefused")<{
  message: string;
  cause?: unknown;
}> {}
export class RootRefused extends TaggedError("RootRefused")<{
  message: string;
  cause?: unknown;
}> {}
export class SearchFailed extends TaggedError("SearchFailed")<{
  message: string;
  cause?: unknown;
}> {}

const cli = standardCli(cleyeCli, pkg);

const INDEX_BOOLEAN_FLAGS = new Set([
  "--detach",
  "--status",
  "--plan",
  "--init",
  "--accept-plan",
  "--help",
  "-h",
]);
const INDEX_VALUE_FLAGS = new Set(["--timeout-ms", "--timeoutMs"]);
const INDEX_USAGE =
  "Usage: rr index [-h|--help] [--timeout-ms|--timeoutMs <ms>] [--detach] [--status] [--plan] [--init] [--accept-plan]";

function rejectUnknownIndexFlags(argv: string[]): boolean {
  if (argv[0] !== "index") return false;
  if (argv.slice(1).some((token) => token === "--help" || token === "-h"))
    return false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") break;
    const [name] = token.split("=", 1);
    if (INDEX_BOOLEAN_FLAGS.has(token)) continue;
    if (INDEX_VALUE_FLAGS.has(name ?? "")) {
      index += 1;
      continue;
    }
    if (
      [...INDEX_BOOLEAN_FLAGS].some(
        (flag) => flag.startsWith("--") && token.startsWith(`${flag}=`),
      )
    ) {
      continue;
    }
    if ([...INDEX_VALUE_FLAGS].some((flag) => token.startsWith(`${flag}=`))) {
      continue;
    }
    if (token.startsWith("-")) {
      process.stderr.write(
        `Error: Unknown flag: ${name ?? token}.\n${INDEX_USAGE}\n`,
      );
      return true;
    }
  }
  return false;
}

function rejectNestedVersion(argv: string[]): boolean {
  const route = argv[0];
  if (route === undefined || route.startsWith("-") || route === "index")
    return false;
  const versionFlag = argv
    .slice(1)
    .find((token) =>
      ["--version", "-V"].includes(token.split("=", 1)[0] ?? ""),
    );
  if (versionFlag === undefined) return false;
  process.stderr.write(
    `Error: Unknown flag: ${versionFlag}.\nUse 'rr ${route} --help' to see accepted flags.\n`,
  );
  return true;
}

const ROUTES = [
  "concept",
  "battery",
  "literal",
  "exhaustive",
  "files",
  "structural",
  "symbol",
] as const;

type Route = (typeof ROUTES)[number];

// Names say what the caller wants, not which engine answers (2026-10-01, owner asked whether the
// mental model and naming were good enough; they were not: "concept", "battery", "exhaustive",
// "structural" named the machinery). The old names stay as aliases, so every existing command line
// keeps working.
const PRIMARY: Record<Route, string> = {
  concept: "about",
  battery: "absent",
  literal: "text",
  exhaustive: "regex",
  files: "files",
  structural: "shape",
  symbol: "symbol",
};
const DESCRIBE: Record<Route, string> = {
  concept:
    "Code and notes ABOUT a meaning (semantic; English or Japanese): rr about 'retry with backoff' [--lang markdown].",
  battery:
    "Check that something is ABSENT: >=3 paraphrases (JA/EN); all must miss before claiming it does not exist [--lang <ccc language>].",
  literal: "Exact TEXT, as written: rr text 'INDEXED_AT'.",
  exhaustive: "Every match of a REGEX: rr regex 'fn\\s+main'.",
  files: "FILES by glob: rr files '**/*.toml'.",
  structural:
    "Code of a given SHAPE, by example: rr shape 'foo(\\(ARGS*\\))' [--lang python].",
  symbol:
    "A known symbol's definition/references belong to Serena (this route only says so).",
};
const aliasOf = (route: Route): { alias: string[] } => ({
  alias: PRIMARY[route] === route ? [] : [route],
});

// The routes that delegate to rg -- shared by runRg (which dispatches on it) and lexicalMissLine
// (which reports on the same set), so the two stay in lockstep instead of each declaring its own
// copy of the literal union.
type RgRoute = "literal" | "exhaustive" | "files";

// Exact text `ccc grep` (v0.2.41) prints, and the ONLY thing it prints, on a genuine no-match.
// See runCccGrep for why exact-whole-output equality is used instead of a substring test.
const CCC_GREP_NO_MATCH_TEXT = "No matches found.";

const rawString = (value: string): string => value;

const VALUE_FLAGS: Record<string, string> = {
  "--query": "query",
  "-q": "query",
  "--path": "path",
  "-p": "path",
  "--project": "project",
  "--glob": "glob",
  "-g": "glob",
  "--lang": "lang",
  "--limit": "limit",
  "--timeout-ms": "timeout-ms",
  "--timeoutMs": "timeout-ms",
  "--context": "context",
};
const NUMERIC_VALUE_FLAGS = new Set([
  "--limit",
  "--timeout-ms",
  "--timeoutMs",
  "--context",
]);

function normalizeNegativeNumericValues(argv: string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    const next = argv[index + 1];
    if (
      NUMERIC_VALUE_FLAGS.has(token) &&
      next !== undefined &&
      /^-\d+$/u.test(next)
    ) {
      normalized.push(`${token}=${next}`);
      index += 1;
      continue;
    }
    normalized.push(token);
  }
  return normalized;
}

function missingFlagValue(argv: string[]): UsageRefused | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") break;
    const name = VALUE_FLAGS[token];
    if (name === undefined) continue;
    const value = argv[index + 1];
    if (
      value === undefined ||
      (value.startsWith("-") && !NUMERIC_VALUE_FLAGS.has(token))
    ) {
      return new UsageRefused({ message: `--${name} requires a value` });
    }
  }
  return undefined;
}

let commandResult: Result<number, RrFailure> = Result.ok(0);

async function recordResult(
  result: Promise<Result<number, RrFailure>>,
): Promise<void> {
  commandResult = await result;
}

function exactlyOneQuery(
  route: string,
  queries: string[],
): Result<string, RrFailure> {
  const query = queries[0];
  if (queries.length !== 1 || query === undefined || query.trim() === "") {
    return Result.err(
      new UsageRefused({
        message: `${route} requires exactly one non-empty --query`,
      }),
    );
  }
  return Result.ok(query);
}

function atMostOnePath(
  route: string,
  paths: string[],
): Result<void, RrFailure> {
  if (paths.length > 1) {
    return Result.err(
      new UsageRefused({ message: `${route} accepts at most one --path glob` }),
    );
  }
  return Result.ok();
}

// --project selects the working directory for the backend. --path remains a filter INSIDE it.
// Keep the default cwd behavior for callers that do not select another project.
async function registeredRoots(): Promise<
  Result<{ existing: string[]; missing: string[] }, RrFailure>
> {
  const ccc = requireExecutable("ccc");
  if (ccc.isErr()) return Result.err(ccc.error);
  const status = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        [ccc.value, "daemon", "status"],
        2_000,
        false,
        process.cwd(),
        false,
      ),
    catch: failedAs(RootRefused),
  });
  if (status.isErr()) return Result.err(status.error);
  if (status.value.exitCode !== 0 || status.value.timedOut)
    return Result.err(
      new RootRefused({ message: "could not read ccc daemon registrations" }),
    );
  const parsed = parseDaemonStatus(status.value.stdout);
  if (parsed.kind === "unrecognized")
    return Result.err(
      new RootRefused({
        message: "ccc daemon status unknown: unrecognized output",
      }),
    );
  const paths =
    parsed.kind === "projects" ? parsed.projects.map((item) => item.path) : [];
  const checked = await Promise.all(
    paths.map(async (path) => {
      const info = await Result.tryPromise({
        try: () => stat(path),
        catch: failedAs(RootRefused),
      });
      return { path, exists: info.isOk() && info.value.isDirectory() };
    }),
  );
  return Result.ok({
    existing: checked.filter((item) => item.exists).map((item) => item.path),
    missing: checked.filter((item) => !item.exists).map((item) => item.path),
  });
}

async function targetProject(
  path: string | undefined,
  lexical: boolean,
): Promise<Result<string, RrFailure>> {
  if (path === undefined) return Result.ok(process.cwd());
  if (lexical) {
    const target = await Result.tryPromise({
      try: () => realpath(resolve(path)),
      catch: failedAs(RootRefused),
    });
    if (target.isOk() && (await hasRootSettings(target.value)))
      return Result.ok(target.value);
    const roots = await registeredRoots();
    if (roots.isErr())
      return Result.err(
        new RootRefused({
          message: `unknown root ${path}; registered roots unknown: ${roots.error.message}`,
        }),
      );
    const existing = roots.value.existing;
    return Result.err(
      new RootRefused({
        message: `unknown root ${path}; registered roots that exist: ${existing.length === 0 ? "(none)" : existing.join(", ")}`,
      }),
    );
  }
  // A registered root, or a jj workspace of one, is a target whether or not the daemon has it
  // loaded right now: the search resolves a workspace to its backing repo's index, as it does
  // without --project, and the freshness check (not the daemon) decides whether it can answer.
  const named = await Result.tryPromise({
    try: () => realpath(resolve(path)),
    catch: failedAs(RootRefused),
  });
  if (named.isOk()) {
    const resolution = await resolveRegisteredProject(named.value);
    if (
      resolution !== null &&
      (resolution.project === named.value ||
        resolution.workspace === named.value)
    )
      return Result.ok(named.value);
  }
  const roots = await registeredRoots();
  if (roots.isErr()) return Result.err(roots.error);
  if (roots.value.existing.length === 0 && roots.value.missing.length === 0)
    return Result.err(
      new RootRefused({ message: "ccc daemon has no projects loaded" }),
    );
  const target = await Result.tryPromise({
    try: () => realpath(resolve(path)),
    catch: failedAs(RootRefused),
  });
  const canonicalRoots = await Promise.all(
    roots.value.existing.map(async (root) => {
      const canonical = await Result.tryPromise({
        try: () => realpath(root),
        catch: failedAs(RootRefused),
      });
      return canonical.isOk() ? canonical.value : root;
    }),
  );
  if (target.isErr() || !canonicalRoots.includes(target.value))
    return Result.err(
      new RootRefused({
        message: `unknown root ${path}; registered roots that exist: ${roots.value.existing.length === 0 ? "(none)" : roots.value.existing.join(", ")}`,
      }),
    );
  return Result.ok(target.value);
}

async function hasRootSettings(path: string): Promise<boolean> {
  const settings = await Result.tryPromise({
    try: () => stat(resolve(path, ".cocoindex_code/settings.yml")),
    catch: failedAs(SearchFailed),
  });
  return settings.isOk() && settings.value.isFile();
}

function rootKind(path: string): "primary" | "worktree" | "cache" {
  const catalog = resolve(homedir(), ".cache/repo-retrieve/catalog");
  const catalogRelative = relative(catalog, path);
  if (
    catalogRelative !== "" &&
    !catalogRelative.startsWith(`..${sep}`) &&
    catalogRelative !== ".." &&
    !isAbsolute(catalogRelative)
  )
    return "cache";
  const parts = resolve(path).split(sep);
  if (
    parts.some(
      (part, index) =>
        part.endsWith(".ws") && (parts[index + 1]?.startsWith("ws_") ?? false),
    )
  )
    return "worktree";
  return "primary";
}

function rootsCommand() {
  return command(
    {
      name: "roots",
      parameters: [],
      strictFlags: true,

      help: {
        description:
          "List primary registered roots; use --all to include worktrees and caches.",
      },
      flags: { all: { type: Boolean }, json: { type: Boolean } },
    },
    async (parsed) => {
      if (parsed._.length > 0) {
        commandResult = Result.err(
          new UsageRefused({ message: "roots takes no arguments" }),
        );
        return;
      }
      const roots = await registeredRoots();
      if (roots.isErr()) {
        commandResult = Result.err(roots.error);
        return;
      }
      if (roots.value.existing.length === 0 && roots.value.missing.length === 0)
        process.stderr.write(
          "DEGRADED: ccc daemon has no projects loaded; registered roots are unknown.\n",
        );
      const entries = [
        ...roots.value.existing.map((path) => ({ path, exists: true })),
        ...roots.value.missing.map((path) => ({ path, exists: false })),
      ].map((entry) => ({
        path: entry.path,
        exists: entry.exists,
        kind: rootKind(entry.path),
      }));
      const selected =
        parsed.flags.all === true
          ? entries
          : entries.filter((entry) => entry.kind === "primary");
      if (parsed.flags.json === true) {
        process.stdout.write(`${JSON.stringify(selected)}\n`);
      } else {
        for (const entry of selected.filter((item) => item.exists))
          process.stdout.write(`${entry.path}\n`);
        for (const entry of selected.filter((item) => !item.exists))
          process.stderr.write(`stale registration: ${entry.path} (missing)\n`);
        const staleWorktrees = entries.filter(
          (entry) => entry.kind === "worktree" && !entry.exists,
        ).length;
        if (parsed.flags.all !== true && staleWorktrees > 0)
          process.stderr.write(
            `stale worktree registrations: ${staleWorktrees}\n`,
          );
      }
      commandResult = Result.ok(0);
    },
  );
}

function cccResultCount(stdout: string): number {
  return stdout.match(/^--- Result \d+ \(/gmu)?.length ?? 0;
}

function indexingProgress(stdout: string): {
  filesListed: string;
  filesAdded: string;
} {
  const match = stdout.match(
    /Indexing(?: in progress)?:\s*(\d+) files listed\s*\|\s*(\d+) added/iu,
  );
  return {
    filesListed: match?.[1] ?? "unknown",
    filesAdded: match?.[2] ?? "unknown",
  };
}

async function reportBusySearch(
  ccc: string,
  route: "concept" | "battery",
  project: string,
  statusOutput: string,
  indexPid: number | null,
  timeoutMs: number,
): Promise<void> {
  let progress = indexingProgress(statusOutput);
  if (progress.filesListed === "unknown" || progress.filesAdded === "unknown") {
    const projectStatus = await Result.tryPromise({
      try: () =>
        runChildCaptured(
          [ccc, "status"],
          Math.min(500, timeoutMs),
          false,
          project,
          false,
        ),
      catch: failedAs(SearchFailed),
    });
    if (
      projectStatus.isOk() &&
      projectStatus.value.exitCode === 0 &&
      !projectStatus.value.timedOut
    ) {
      const projectProgress = indexingProgress(projectStatus.value.stdout);
      progress = {
        filesListed:
          progress.filesListed === "unknown"
            ? projectProgress.filesListed
            : progress.filesListed,
        filesAdded:
          progress.filesAdded === "unknown"
            ? projectProgress.filesAdded
            : progress.filesAdded,
      };
    }
  }
  process.stderr.write(
    `daemon busy indexing ${project}: ${progress.filesListed} files listed, ${progress.filesAdded} added\n`,
  );
  process.stderr.write(
    `RESULT: BUSY route=${route}; reindex running for project=${project} (pid ${indexPid ?? "unknown"}); retry after the index or use lexical routes rr text|regex|files\n`,
  );
}

function daemonIndexingActivity(status: DaemonStatus): string {
  if (status.kind === "unrecognized")
    return "unknown (unrecognized daemon status)";
  const projects =
    status.kind === "projects"
      ? status.projects
          .filter((item) => item.state === "indexing")
          .map((item) => `project=${JSON.stringify(item.path)} state=indexing`)
      : [];
  return projects.length === 0 ? "none reported" : projects.join("; ");
}

function projectIndexing(status: DaemonStatus, project: string): boolean {
  return (
    status.kind === "projects" &&
    status.projects.some(
      (item) => item.path === project && item.state === "indexing",
    )
  );
}

async function classifyTimedOutSearch(
  ccc: string,
  route: "concept" | "battery",
  project: string,
  timeoutMs: number,
  indexing: boolean,
  statusOutput: string,
  parsedStatus: DaemonStatus,
  indexPid: number | null,
): Promise<Result<number, RrFailure>> {
  if (indexing) {
    process.stderr.write(
      `DAEMON: indexing observed before search: ${daemonIndexingActivity(parsedStatus)}\n`,
    );
    await reportBusySearch(
      ccc,
      route,
      project,
      statusOutput,
      indexPid,
      timeoutMs,
    );
    return Result.ok(75);
  }

  // Indexing may have started after the pre-search status check. Recheck at the timeout boundary
  // before calling the search child broken; keep this probe bounded and quiet.
  const timeoutStatus = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        [ccc, "daemon", "status"],
        Math.min(500, timeoutMs),
        false,
        project,
        false,
      ),
    catch: failedAs(SearchFailed),
  });
  const statusAvailable =
    timeoutStatus.isOk() &&
    timeoutStatus.value.exitCode === 0 &&
    !timeoutStatus.value.timedOut;
  const observed = statusAvailable ? timeoutStatus.value.stdout : "";
  const parsedTimeout = statusAvailable ? parseDaemonStatus(observed) : null;
  if (parsedTimeout !== null && projectIndexing(parsedTimeout, project)) {
    process.stderr.write(
      `DAEMON: indexing observed at timeout: ${daemonIndexingActivity(parsedTimeout)}\n`,
    );
    await reportBusySearch(ccc, route, project, observed, null, timeoutMs);
    return Result.ok(75);
  }

  process.stderr.write(
    `FATAL: search child timed out after ${timeoutMs}ms: ${ccc}; daemon-wide indexing observed before search: ${daemonIndexingActivity(parsedStatus)}; at timeout: ${parsedTimeout === null ? "status unavailable" : daemonIndexingActivity(parsedTimeout)}\n`,
  );
  return Result.ok(124);
}

function backingIndexNote(project: string): void {
  process.stderr.write(
    `INDEX: backing repo ${project} (workspace changes are not indexed; use rr text / rr regex for them)\n`,
  );
}

async function mapBackingResultPaths(
  output: string,
  project: string,
  workspace: string | null,
): Promise<string> {
  if (workspace === null) return output;
  const prefix = project.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const matches = [
    ...output.matchAll(new RegExp(`${prefix}([/\\\\][^\\s:|]+)`, "gu")),
  ];
  const replacements = await Promise.all(
    matches.map(async (match) => {
      const suffix = match[1];
      if (suffix === undefined) return match[0];
      const relativePath = suffix.replaceAll("\\", "/").replace(/^[/\\]+/u, "");
      const workspacePath = resolve(workspace, relativePath);
      const exists = await Result.tryPromise({
        try: () => access(workspacePath),
        catch: failedAs(SearchFailed),
      });
      return exists.isOk() ? workspacePath : match[0];
    }),
  );
  let mapped = "";
  let cursor = 0;
  matches.forEach((match, index) => {
    const start = match.index;
    mapped += output.slice(cursor, start) + (replacements[index] ?? match[0]);
    cursor = start + match[0].length;
  });
  return mapped + output.slice(cursor);
}

/** A lagging index as the result stamp sees it, after naming what it cannot see on stderr. */
function lagging(index: LaggingIndex): {
  status: "lagging";
  watermark: Watermark;
  changed: ReadonlySet<string>;
} {
  const shown = index.inScope.slice(0, 20);
  const more = index.inScope.length > shown.length ? ", …" : "";
  const inScope =
    index.inScope.length === 0
      ? "none of them in the index scope"
      : `${index.inScope.length} in the index scope, check them lexically (rr text / rr regex): ` +
        `${shown.join(", ")}${more}`;
  const catchingUp =
    index.refusal === undefined
      ? "a reindex is catching up in the background"
      : `the rebuild at the current HEAD is refused and cannot catch up: ${index.refusal}`;
  process.stderr.write(
    `INDEX: lagging ${index.behind} commit(s) behind HEAD; results reflect the index built at ` +
      `HEAD=${headLabel(index.watermark.head)} (indexedAt=${index.watermark.indexedAt}); ` +
      `${catchingUp}. ${index.changed.length} file(s) changed since, ${inScope}\n`,
  );
  return {
    status: "lagging",
    watermark: index.watermark,
    changed: new Set(index.changed),
  };
}

/**
 * Marks each result row (`File: <path>:…`) whose file changed since the index's commit. `changed`
 * holds project-relative paths; a row may quote the absolute path under `project`.
 */
function markChangedRows(
  text: string,
  changed: ReadonlySet<string>,
  head: string | null,
  project: string,
): string {
  return text
    .split("\n")
    .map((line) => {
      const quoted = /^File: ([^\s:]+)/u.exec(line)?.[1];
      const path =
        quoted?.startsWith(`${project}/`) === true
          ? quoted.slice(project.length + 1)
          : quoted;
      return path !== undefined && changed.has(path)
        ? `${line}  [changed since HEAD=${headLabel(head)}]`
        : line;
    })
    .join("\n");
}

async function daemonAvailability(project: string): Promise<string> {
  const ccc = requireExecutable("ccc");
  if (ccc.isErr()) return "ccc is not available on PATH";
  const status = await Result.tryPromise({
    try: () =>
      runChildCaptured([ccc.value, "daemon", "status"], 2_000, false, project),
    catch: failedAs(SearchFailed),
  });
  if (status.isErr())
    return `ccc daemon status could not be read: ${status.error.message}`;
  // Exit 124 is this 2 s read timing out: a daemon busy indexing answers late, so the timeout says
  // "busy", not "down" (soks, 2026-12-04: "available" and "unavailable" 18 s apart mid-index).
  if (status.value.exitCode === 124)
    return "ccc daemon did not answer its status within 2 s (busy, often indexing); see 'rr index --status'";
  if (status.value.exitCode !== 0)
    return `ccc daemon status failed (exit ${status.value.exitCode}); the daemon is unavailable`;
  const parsed = parseDaemonStatus(status.value.stdout);
  if (parsed.kind === "unrecognized")
    return "ccc daemon status unknown: unrecognized output";
  const projectStatus =
    parsed.kind === "projects"
      ? parsed.projects.find((item) => item.path === project)
      : undefined;
  return projectStatus === undefined
    ? "ccc daemon is available; this project has no listed index"
    : `ccc daemon is available (${projectStatus.path} [${projectStatus.state}])`;
}

async function writeNoIndexDiagnostic(
  route: string,
  project: string,
  freshnessMessage: string,
  json: boolean,
): Promise<void> {
  const failure = await lastReindexFailure(project);
  const reindex = await requestAutoReindex(project);
  const staleSince =
    freshnessMessage.match(/index was built at HEAD=([^ ]+)/u)?.[1] ??
    freshnessMessage.match(/current HEAD=([^;]+);/u)?.[1] ??
    "unknown";
  if (failure !== undefined) {
    process.stderr.write(
      `INDEX: stale since ${staleSince}; the last reindex at this HEAD failed (${failure}); ` +
        `waiting cannot certify HEAD until that cause is fixed; full plan: 'rr index --status'; ` +
        `lexical routes now: rr text/regex/files\n`,
    );
  } else if (reindex.isErr()) {
    process.stderr.write(
      `INDEX: stale since ${staleSince}; reindex could not start (${reindex.error.message}); lexical routes now: rr text/regex/files\n`,
    );
  } else if (reindex.value.started) {
    process.stderr.write(
      `INDEX: stale since ${staleSince}; reindex is running (pid ${reindex.value.pid ?? "unknown"}); check progress with 'rr index --status'; lexical routes now: rr text/regex/files\n`,
    );
  } else {
    process.stderr.write(
      `INDEX: stale since ${staleSince}; reindex not requested by this call (recent request or request in progress); check progress with 'rr index --status'; lexical routes now: rr text/regex/files\n`,
    );
  }
  const daemon = await daemonAvailability(project);
  process.stderr.write(
    freshnessMessage +
      `Cause: no current certified ccc index is recorded for this repo; ${daemon}.\n` +
      (failure !== undefined
        ? `Repair: the repository owner removes the refused cause (the refusal above names the limit ` +
          `and the largest folders; exclude folders in .cocoindex_code/settings.yml), then 'repo-retrieve index'.\n`
        : "") +
      (failure === undefined && reindex.isErr()
        ? `Repair: from this project root run 'rr index --init' if it is not registered, then ` +
          `'repo-retrieve index' to run ccc index and record the freshness watermark.\n`
        : "") +
      `Available now: lexical routes 'rr text', 'rr regex', and 'rr files' read the working tree.\n`,
  );
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        status: "NO_INDEX",
        verdict: "UNVERIFIED",
        route,
        project,
      })}\n`,
    );
  }
}

// Same `| undefined` reasoning as SearchFlags above: this is always called with a SearchFlags
// value (or a slice of one), whose optional fields are real present-with-undefined keys.
function rgFlags(values: {
  glob?: string[] | undefined;
  ignoreCase?: boolean | undefined;
  hidden?: boolean | undefined;
  context?: number | undefined;
  filesWithMatches?: boolean | undefined;
  count?: boolean | undefined;
  limit?: number | undefined;
  multiline?: boolean | undefined;
  multilineDotall?: boolean | undefined;
}): Result<string[], RrFailure> {
  if (values.filesWithMatches === true && values.count === true) {
    return Result.err(
      new UsageRefused({
        message: "--files-with-matches and --count are mutually exclusive",
      }),
    );
  }

  const flags: string[] = ["--color", "never", "--no-config"];
  if (values.ignoreCase === true) flags.push("--ignore-case");
  if (values.hidden === true) flags.push("--hidden");
  if (values.context !== undefined) {
    flags.push("--context", String(values.context));
  }
  if (values.filesWithMatches === true) flags.push("--files-with-matches");
  if (values.count === true) flags.push("--count");
  // `-U`/`--multiline`, exposed 2026-09-17 after a measured miss (soks corpus, hard-wrapped
  // knowledge/ prose): a phrase whose file has a real line break INSIDE it can never match
  // `literal`/`exhaustive` without this, because rg matches per physical line by default. This
  // flag alone is NOT the fix for a blind "find this exact phrase" query -- `--fixed-strings`
  // (literal's own flag, see runRg) cannot express "there might be a newline here", so `literal`
  // still needs the caller to pass a query that itself contains a real newline byte (useful only
  // to CONFIRM a wrap you already located by other means). `exhaustive` is where this earns its
  // keep: its query is a real regex, so a caller who suspects a wrap can write `foo\n?bar` once
  // multiline is on. Verified empirically before shipping (not assumed from rg's docs alone):
  // `rg --fixed-strings -U --multiline -- 'AB' file` where file holds "A\nB" still misses (exit
  // 1) -- multiline lifts the "no match may cross a line" restriction, it does not retroactively
  // let a literal string absorb a newline it never asked for. `--multiline-dotall` only changes
  // `.`'s behavior and rg itself documents it as a no-op without `-U` first (checked live), so no
  // extra validation is added here beyond what rgSearchFlags() already wires straight through.
  if (values.multiline === true) flags.push("--multiline");
  if (values.multilineDotall === true) flags.push("--multiline-dotall");
  // **`literal`/`exhaustive` に `--limit` が無かった**(2026-09-02、腕 0a の報告)。
  //   `concept`/`battery` は最初から `--limit` を持つのに、語彙 route だけ rg の
  //   `-m/--max-count` を露出していなかった——広い正規表現が大きな repo で無制限に
  //   一致を返しうる。rg 自身の `-m` へそのまま渡す(ファイルごとの上限)。
  if (values.limit !== undefined)
    flags.push("--max-count", String(values.limit));
  for (const glob of values.glob ?? []) flags.push("--glob", glob);
  return Result.ok(flags);
}

type ConceptPathOutcome =
  | { kind: "output"; text: string; count: number }
  | { kind: "timeout" }
  | { kind: "failed"; exitCode: number }
  | { kind: "error"; message: string };

// `rr about --path`: exact path-less KNN rounds filtered here (see knn-path-search.ts), with
// ccc's full-scan path search as the fallback. ccc runs from the project root so it applies no
// default path filter of its own (a subdirectory cwd would silently turn every round into a
// full scan).
async function adaptiveConceptPathSearch(args: {
  ccc: string;
  query: string;
  pattern: string;
  langs: string[];
  limit: number;
  offset: number;
  project: string;
  workspace: string | null;
  deadlineAt: number;
  timeoutMs: number;
}): Promise<ConceptPathOutcome> {
  const runCcc = (cccArgs: string[], remainingMs: number) =>
    Result.tryPromise({
      try: () =>
        runChildCaptured(
          cccArgs,
          Math.min(args.timeoutMs, remainingMs),
          false,
          args.project,
          false,
        ),
      catch: failedAs(SearchFailed),
    });
  const langArgs = args.langs.flatMap((lang) => ["--lang", lang]);
  const result = await adaptivePathSearch<string>({
    pattern: args.pattern,
    limit: args.limit,
    offset: args.offset,
    now: () => Temporal.Now.instant().epochMilliseconds,
    deadlineAt: args.deadlineAt,
    knn: async (k, remainingMs) => {
      const ran = await runCcc(
        [
          args.ccc,
          "search",
          args.query,
          "--limit",
          String(k),
          "--json",
          ...langArgs,
        ],
        remainingMs,
      );
      if (ran.isErr()) return { kind: "error", message: ran.error.message };
      if (ran.value.timedOut) return { kind: "timeout" };
      if (ran.value.exitCode !== 0) {
        if (ran.value.stdout !== "") process.stdout.write(ran.value.stdout);
        return { kind: "failed", exitCode: ran.value.exitCode };
      }
      const parsed = parseKnnResponse(ran.value.stdout);
      return parsed.isErr()
        ? { kind: "error", message: parsed.error.message }
        : { kind: "done", value: parsed.value };
    },
    fullScan: async (remainingMs) => {
      const cccArgs = [
        args.ccc,
        "search",
        args.query,
        "--limit",
        String(args.limit),
        ...(args.offset > 0 ? ["--offset", String(args.offset)] : []),
        "--path",
        args.pattern,
        ...langArgs,
      ];
      const ran = await runCcc(cccArgs, remainingMs);
      if (ran.isErr()) return { kind: "error", message: ran.error.message };
      if (ran.value.timedOut) return { kind: "timeout" };
      if (ran.value.exitCode !== 0) {
        const mapped = await mapBackingResultPaths(
          ran.value.stdout,
          args.project,
          args.workspace,
        );
        if (mapped !== "") process.stdout.write(mapped);
        return { kind: "failed", exitCode: ran.value.exitCode };
      }
      return { kind: "done", value: ran.value.stdout };
    },
  });
  process.stderr.write(
    `ROUTE: concept path filter: exact KNN rounds k=[${result.ks.join(",")}] outcome=${result.kind === "rows" ? "knn" : result.kind}\n`,
  );
  if (result.kind === "rows") {
    const text = await mapBackingResultPaths(
      renderKnnRows(result.rows),
      args.project,
      args.workspace,
    );
    return { kind: "output", text, count: result.rows.length };
  }
  if (result.kind === "full-scan") {
    const text = await mapBackingResultPaths(
      result.value,
      args.project,
      args.workspace,
    );
    return { kind: "output", text, count: cccResultCount(result.value) };
  }
  return result;
}

async function runCccSearch(
  route: "concept" | "battery",
  queries: string[],
  path: string | undefined,
  langs: string[],
  limit: number,
  timeoutMs: number,
  cwd: string,
  explicitProject: boolean,
  json: boolean,
): Promise<Result<number, RrFailure>> {
  const resolution = await resolveRegisteredProject(cwd);
  const project = resolution?.project;
  if (
    resolution === null ||
    project === undefined ||
    (explicitProject && project !== cwd && resolution.workspace !== cwd)
  ) {
    return Result.err(
      new SearchFailed({
        message:
          `${route} requested, but ${cwd} is not ccc-registered at that project root; ` +
          "register it with 'rr index --init', or use an explicitly lexical route",
      }),
    );
  }

  if (resolution.workspace !== null) backingIndexNote(project);

  const freshnessResult = await catchUpIndex(project, route);
  if (freshnessResult.isErr()) return Result.err(freshnessResult.error);
  const observed = freshnessResult.value;
  let freshness: {
    status: "fresh" | "lagging";
    watermark: Watermark;
    reindexPid?: number | undefined;
    changed?: ReadonlySet<string> | undefined;
  };
  if (observed.status === "fresh") freshness = observed;
  else if (observed.servable === undefined) {
    await writeNoIndexDiagnostic(route, project, observed.message, json);
    return Result.ok(3);
  } else freshness = lagging(observed.servable);
  // The fresh state carries a watermark; the refusal branch above returns unconditionally. A watermark
  // can only reach this point if checkIndexFreshness confirmed source === "index" (a legacy
  // "stamp" watermark is refused as stale before it ever gets here -- see the source === "stamp"
  // branch there), so every fresh result was produced by `index` observing a real `ccc index`
  // child succeed. There is no second, lower-confidence tier anymore.
  //
  // indexedAt/head ride on EVERY result this function can still produce, not only NO_INDEX
  // (2026-09-04, feature not repair -- see this file's own git history / the forge ledger for
  // the reasoning). Before this, "was the index fresh when this absence was claimed" survived
  // only if a PI remembered to declare `NO_INDEX:<timestamp+watermark>` themselves; a plain
  // NO_MATCH carried nothing. Stamping the success path moves that fact out of memory and into
  // the output for BOTH NO_MATCH and PASS, so a gate can check it later instead of trusting
  // recall. Scoped to concept/battery only (this function's only two callers) -- `structural`
  // and the rg routes read the working tree directly (verified empirically, see the file-header
  // comment above) and have no persisted watermark to stamp; `route=` alone already tells a
  // reader which class a line belongs to, so a missing stamp on those routes is never ambiguous
  // with an omission here.
  //
  // `cite=` (2026-09-08) adds the verbatim `<indexedAt>+<head>` token (see citationToken()) next
  // to the existing separate indexedAt=/head= fields. This turns "the index this claim is about"
  // from something a PI would otherwise reconstruct by hand out of two other fields into a single
  // string that carries straight into a claim -- `--hit PASS:<cite>` or `--hit NO_MATCH:<cite>` --
  // exactly the way row 7's `--hit NO_INDEX:<timestamp+watermark>` already does. A NO_MATCH or a
  // PASS made today keeps `cite=` pointing at the commit it actually searched even after HEAD
  // moves on without it -- the claim was never about "current HEAD" to begin with.
  const confidence =
    `status=${freshness.status} ` +
    `confidence=verified(index) indexedAt=${freshness.watermark.indexedAt} ` +
    `head=${headLabel(freshness.watermark.head)} cite=${citationToken(freshness.watermark)}` +
    (freshness.changed === undefined
      ? ""
      : ` changed_files=${freshness.changed.size}`);
  // Rows of an index behind HEAD say which of their files changed since it was built.
  const rows = (text: string) =>
    freshness.changed === undefined
      ? text
      : markChangedRows(
          text,
          freshness.changed,
          freshness.watermark.head,
          project,
        );

  const ccc = requireExecutable("ccc");
  if (ccc.isErr()) return Result.err(ccc.error);
  const requestedIndexPid =
    freshness.reindexPid ?? (await runningIndexPid(project));
  const statusTimeoutMs = Math.min(
    timeoutMs,
    5_000,
    Math.max(1, Math.floor(9_000 - workElapsedMs())),
  );
  const statusResult = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        [ccc.value, "daemon", "status"],
        statusTimeoutMs,
        false,
        project,
        requestedIndexPid === null,
      ),
    catch: failedAs(SearchFailed),
  });
  if (statusResult.isErr()) return Result.err(statusResult.error);
  const status = statusResult.value;
  if (status.timedOut && requestedIndexPid !== null) {
    await reportBusySearch(
      ccc.value,
      route,
      project,
      status.stdout,
      requestedIndexPid,
      timeoutMs,
    );
    return Result.ok(75);
  }
  if (status.exitCode !== 0) {
    process.stderr.write(
      `FATAL: could not read ccc daemon status before ${route} search\n`,
    );
    return Result.ok(status.exitCode);
  }
  const parsedStatus = parseDaemonStatus(status.stdout);
  if (parsedStatus.kind === "unrecognized")
    process.stderr.write(
      "DAEMON: indexing state unknown (unrecognized daemon status)\n",
    );
  const reindexing = projectIndexing(parsedStatus, project);
  const indexPid = reindexing ? requestedIndexPid : null;
  if (reindexing)
    process.stderr.write(
      `INDEX: reindex running (pid ${indexPid ?? "unknown"})\n`,
    );
  // Include Bun startup, imports, freshness checks, and daemon status in the budget.
  // Leave one second for process termination and delivery of the BUSY result.
  const searchDeadline = reindexing
    ? Temporal.Now.instant().epochMilliseconds +
      Math.min(timeoutMs, Math.floor(9_000 - workElapsedMs()))
    : null;
  const cccPath =
    path === undefined ? undefined : await cccSearchPath(project, path);
  let matchedQueries = 0;
  const conclude = (): Result<number, RrFailure> => {
    if (
      matchedQueries === 0 &&
      route === "battery" &&
      freshness.status === "lagging"
    ) {
      // An empty answer from an index behind HEAD cannot show that something is absent.
      process.stderr.write(
        `RESULT: UNVERIFIED route=${route} engine=ccc queries=${queries.length}; no match in the ` +
          `index behind HEAD, which cannot establish absence; ${confidence}\n`,
      );
      return Result.ok(3);
    }
    if (matchedQueries === 0) {
      process.stderr.write(
        `RESULT: NO_MATCH route=${route} engine=ccc queries=${queries.length}; ` +
          `exit 0 with no result blocks is not PASS and does not by itself prove absence; ` +
          `${confidence}\n`,
      );
      return Result.ok(1);
    }
    process.stdout.write(
      `RESULT: PASS route=${route} engine=ccc queries=${queries.length} ` +
        `queries_with_hits=${matchedQueries} ${confidence}\n`,
    );
    return Result.ok(0);
  };

  const conceptQuery = queries[0];
  if (
    route === "concept" &&
    cccPath !== undefined &&
    conceptQuery !== undefined
  ) {
    process.stderr.write(
      `ROUTE: ${route} -> ccc search (1/1) project=${project}\n`,
    );
    // One deadline from the first ccc call covers every KNN round and the fallback.
    const outcome = await adaptiveConceptPathSearch({
      ccc: ccc.value,
      query: conceptQuery,
      pattern: cccPath,
      langs,
      limit,
      offset: 0,
      project,
      workspace: resolution.workspace,
      deadlineAt:
        searchDeadline ?? Temporal.Now.instant().epochMilliseconds + timeoutMs,
      timeoutMs,
    });
    if (outcome.kind === "timeout") {
      return classifyTimedOutSearch(
        ccc.value,
        route,
        project,
        timeoutMs,
        reindexing,
        status.stdout,
        parsedStatus,
        indexPid,
      );
    }
    if (outcome.kind === "failed") return Result.ok(outcome.exitCode);
    if (outcome.kind === "error")
      return Result.err(new SearchFailed({ message: outcome.message }));
    if (outcome.text !== "") process.stdout.write(rows(outcome.text));
    if (outcome.count > 0) matchedQueries += 1;
    return conclude();
  }

  for (const [index, query] of queries.entries()) {
    const remainingMs =
      searchDeadline === null
        ? timeoutMs
        : searchDeadline - Temporal.Now.instant().epochMilliseconds;
    if (remainingMs <= 0) {
      process.stderr.write(
        `RESULT: BUSY route=${route}; reindex running for project=${project} (pid ${indexPid ?? "unknown"}); lexical routes work now: rr text|regex|files\n`,
      );
      return Result.ok(75);
    }
    const searchArgs = [ccc.value, "search", query, "--limit", String(limit)];
    if (cccPath !== undefined) searchArgs.push("--path", cccPath);
    for (const lang of langs) searchArgs.push("--lang", lang);

    process.stderr.write(
      `ROUTE: ${route} -> ccc search (${index + 1}/${queries.length}) project=${project}\n`,
    );
    const searchResult = await Result.tryPromise({
      try: () =>
        runChildCaptured(
          searchArgs,
          Math.min(timeoutMs, remainingMs),
          false,
          project,
          false,
        ),
      catch: failedAs(SearchFailed),
    });
    if (searchResult.isErr()) return Result.err(searchResult.error);
    const result = searchResult.value;
    const mappedOutput = await mapBackingResultPaths(
      result.stdout,
      project,
      resolution.workspace,
    );
    if (mappedOutput !== "") process.stdout.write(rows(mappedOutput));
    if (result.timedOut) {
      return classifyTimedOutSearch(
        ccc.value,
        route,
        project,
        Math.min(timeoutMs, remainingMs),
        reindexing,
        status.stdout,
        parsedStatus,
        indexPid,
      );
    }
    if (result.exitCode !== 0) return Result.ok(result.exitCode);
    if (cccResultCount(result.stdout) > 0) matchedQueries += 1;
  }

  return conclude();
}

async function runRg(
  route: RgRoute,
  query: string | undefined,
  paths: string[],
  values: Parameters<typeof rgFlags>[0],
  timeoutMs: number,
  cwd: string,
): Promise<Result<number, RrFailure>> {
  if (
    route !== "files" &&
    paths.some((path) => isOutsideProjectPath(cwd, path))
  ) {
    return Result.err(
      new SearchFailed({
        message: `${route} --path must stay inside selected project root ${cwd}`,
      }),
    );
  }
  const rg = requireExecutable("rg");
  if (rg.isErr()) return Result.err(rg.error);
  const flags = rgFlags(values);
  if (flags.isErr()) return Result.err(flags.error);
  let rgArgs: string[];
  if (route === "files") {
    rgArgs = [rg.value, "--files", ...flags.value, ...paths];
  } else {
    const fixedStrings = route === "literal" ? ["--fixed-strings"] : [];
    rgArgs = [
      rg.value,
      ...fixedStrings,
      "--line-number",
      ...flags.value,
      "--",
      query ?? "",
      ...paths,
    ];
  }

  process.stderr.write(`ROUTE: ${route} -> rg project=${cwd}\n`);
  const child = await Result.tryPromise({
    try: () => runChild(rgArgs, timeoutMs, cwd),
    catch: failedAs(SearchFailed),
  });
  if (child.isErr()) return Result.err(child.error);
  const exitCode = child.value;
  if (exitCode === 0) {
    process.stdout.write(`RESULT: PASS route=${route} engine=rg\n`);
  } else if (exitCode === 1) {
    process.stderr.write(
      lexicalMissLine(route, query, paths, values.glob ?? [], cwd),
    );
  }
  return Result.ok(exitCode);
}

function isOutsideProjectPath(project: string, path: string): boolean {
  const root = resolve(project);
  const candidate = resolve(root, path);
  const fromRoot = relative(root, candidate);
  return (
    fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)
  );
}

async function runCccGrep(
  query: string,
  path: string | undefined,
  langs: string[],
  timeoutMs: number,
  cwd: string,
): Promise<Result<number, RrFailure>> {
  const resolution = await resolveRegisteredProject(cwd);
  if (resolution === null)
    return Result.err(
      new SearchFailed({
        message: `structural requested, but ${cwd} is not ccc-registered`,
      }),
    );
  const project = resolution.project;
  const freshness = await catchUpIndex(project, "structural");
  if (freshness.isErr()) return Result.err(freshness.error);
  if (freshness.value.status === "stale") {
    await writeNoIndexDiagnostic(
      "structural",
      project,
      freshness.value.message,
      false,
    );
    return Result.ok(3);
  }
  const ccc = requireExecutable("ccc");
  if (ccc.isErr()) return Result.err(ccc.error);
  const grepArgs = [ccc.value, "grep", query];
  if (path !== undefined) grepArgs.push("--path", path);
  for (const lang of langs) grepArgs.push("--lang", lang);
  process.stderr.write(`ROUTE: structural -> ccc grep project=${cwd}\n`);
  const child = await Result.tryPromise({
    try: () => runChildCaptured(grepArgs, timeoutMs, true, cwd),
    catch: failedAs(SearchFailed),
  });
  if (child.isErr()) return Result.err(child.error);
  const result = child.value;
  if (result.exitCode !== 0) return Result.ok(result.exitCode);
  // `ccc grep` (checked: v0.2.41, `ccc grep --help`) prints exactly the sentence
  // "No matches found." and nothing else on a genuine no-match, exit 0 -- there is no --json,
  // --count, or other machine-readable signal for this subcommand (search has --json; grep
  // does not). A prior version of this check tested only `stdout.trim() === ""`, which real
  // `ccc grep` never produces on a no-match (reproduced live: `ccc grep` on a guaranteed-absent
  // pattern printed "No matches found." and exited 0, and the old check let it through as
  // RESULT: PASS). A plain substring test on that sentence is itself spoofable: grepping a
  // file whose OWN content contains the literal text "No matches found." returns that text as
  // part of a REAL match's output (`path\nline| content`), so a substring match would
  // misreport a genuine hit as NO_MATCH. Comparing the ENTIRE trimmed output for exact equality
  // avoids that: ccc's match format always leads with a path/line block and can never collapse
  // to just this one sentence. Accepted failure mode: if a future ccc version changes this
  // exact wording, the check silently stops firing and structural again reports PASS on a
  // genuine no-match -- the same defect this closes, not a new one it introduces, and worth
  // re-verifying against `ccc grep --help`/CHANGELOG on any ccc upgrade.
  if (result.stdout.trim() === CCC_GREP_NO_MATCH_TEXT) {
    process.stderr.write(
      "RESULT: NO_MATCH route=structural engine=ccc-grep; ccc reported no matches\n",
    );
    return Result.ok(1);
  }
  if (result.stdout.trim() === "") {
    // Not observed on the checked ccc version, but cheap defensive coverage in case a
    // future version goes back to signalling no-match via empty output instead of the
    // sentence above.
    process.stderr.write(
      "RESULT: NO_MATCH route=structural engine=ccc-grep; empty output is not PASS\n",
    );
    return Result.ok(1);
  }
  process.stdout.write(
    "RESULT: PASS route=structural engine=ccc-grep status=fresh\n",
  );
  return Result.ok(0);
}

/**
 * **語彙で外したことは、無いことではない。**その一行を `NO_MATCH` に付ける。
 *
 * WHY: 語彙 route の `NO_MATCH` は `RESULT: NO_MATCH route=literal engine=rg` の一行だけで、
 *   **注意書きが無かった**——ccc 側の `NO_MATCH` には
 *   「exit 0 with no result blocks is not PASS and does not by itself prove absence」が付いて
 *   いるのに、語彙側には無い。腕はそこから「無い」と読み、不在の主張や新規実装の判断に使う。
 *
 * **当初の設計(①)は、ここで意味検索を自動発火させて
 *   `NO_MATCH(語彙、意味では N 件)` と `NO_MATCH(両方)` を分ける、というものだった。
 *   実装して実測し、前提が偽であることが分かったので採らない**——
 *
 *     件数: ccc search は常に上限まで返す。`--limit 5` なら不在の語でも 5 件。**情報が無い。**
 *     score: 在る 6 問 0.879〜0.930 / 無い 6 問 0.824〜0.895。**帯が重なる。**
 *            無意味な子音列 `wpfjkd nvqxzl bmtrhg` が 0.873、実在する主題
 *            「overlay で子プロセスを隔離する」が 0.879——**閾値を置けない。**
 *
 *   件数でも score でも分離しないので、道具が「語が違うだけで在る」と言えば、それは
 *   **捏造した信号**である。誤った信号は信号が無いより悪い(誤った分母が正しい分母より
 *   危険であるのと同じ理由——測ったことになってしまう)。
 *
 * だから付けるのは**判定ではなく、次に打てる route** だけにする。撃たないので遅くもならない。
 *
 * ADDENDUM (2026-09-17, soks corpus 実測報告): 語彙で外れていなくても NO_MATCH になる別の系統が
 * ある——rg は行単位で照合するので、hard-wrap で一致点に改行が挟まった file はどちらの語彙
 * route でも見つからない。同一文で全文 23 件・短い断片 45 件という実測差(soks-agt_bdpp、
 * 2026-09-17)がこれを裏付ける。言い換え(battery/concept)はこの系統には効かないので、
 * 別の一行として案内する(既存の語彙キャベアットを書き換えない——原因が違う)。
 * `--multiline`(-U)は rg 側の制約を外すだけで、跨ぐ正規表現を書くのは呼び出し側の責務のまま
 * ——実測: `--fixed-strings -U --multiline` の生の literal 文字列だけでは効かない
 * (2026-09-17 実測、rgFlags() のコメント参照)。
 */
function lexicalMissLine(
  route: RgRoute,
  query: string | undefined,
  paths: string[],
  globs: string[],
  cwd: string,
): string {
  const head = `RESULT: NO_MATCH route=${route} engine=rg`;
  const scope = `SCOPE: searched root=${cwd}; paths outside it were NOT searched.\n`;
  const scopeInputs = [
    ...paths,
    ...globs,
    ...(query === undefined ? [] : [query]),
  ];
  const scratchLooking = scopeInputs.some((value) =>
    /[/\\]|(?:scratch|session|tmp|claude|concept[_-]\d)/iu.test(value),
  );
  const scratchHint = scratchLooking
    ? `Outside this repo, also check the session scratchpad root /tmp/claude-<uid>/ and $TMPDIR. ` +
      `From outside any registered ccc project, plain fd/rg with an explicit path there is allowed.\n`
    : "";
  if (route === "files") {
    return `${head}; glob に一致する path が無い(内容は見ていない)\n${scope}${scratchHint}`;
  }
  return (
    `${head}; **語彙で外しただけであって、不在の証明ではない。**` +
    `この repo の記録は同じ事柄を別の語で書く(日本語/英語、略号/正式名)。\n` +
    scope +
    scratchHint +
    `  不在を主張する前に: repo-retrieve battery --queries "<3本以上の言い換え>"` +
    (query === undefined
      ? ""
      : `\n  意味で引き直す: repo-retrieve concept --query ${JSON.stringify(query)}`) +
    `\n  **意味検索の応答は不在を否定も肯定もしない**——件数は常に上限まで返り、` +
    `score は在る/無いを分離しない(実測 2026-09-02)。読むのは中身であって件数ではない。\n` +
    // 2026-09-17, soks corpus からの実測報告: rg は行単位で照合するので、hard-wrap された散文
    // (knowledge/ 系に多い)で一致点の内側に改行が落ちている file は、語彙を変えても
    // NO_MATCH のまま——言い換えでは直らない別の失敗系統。同一文で全文 23 件・断片 45 件と
    // 実測差が出た(短い断片ほど改行を跨がずに収まりやすいため)。
    `  **改行またぎの可能性**: hard-wrap で一致点に改行が挟まると、言い換えても直らない。` +
    `短い部分文字列(改行を跨がない長さ)で引き直すか、--multiline(規約は跨げる正規表現側で` +
    `\\n? を書く側の責務、--multiline はそれを許可するだけ)を試すこと。\n`
  );
}

// Every field is `| undefined`, not just optional: this type receives cleye's `parsed.flags`
// directly, where a flag with no default is always a present key holding `undefined` (a real,
// distinct state -- see the `?? <default>` / `!== undefined` reads throughout this file), not an
// absent key. exactOptionalPropertyTypes distinguishes the two, so the type must say which one
// this is.
type SearchFlags = {
  query?: string[] | undefined;
  path?: string[] | undefined;
  lang?: string[] | undefined;
  project?: string | undefined;
  glob?: string[] | undefined;
  limit?: number | undefined;
  timeoutMs?: number | undefined;
  refresh?: boolean | undefined;
  ignoreCase?: boolean | undefined;
  hidden?: boolean | undefined;
  context?: number | undefined;
  filesWithMatches?: boolean | undefined;
  count?: boolean | undefined;
  multiline?: boolean | undefined;
  multilineDotall?: boolean | undefined;
  json?: boolean | undefined;
};

type RawSearchFlags = Omit<SearchFlags, "limit" | "timeoutMs" | "context"> & {
  limit?: string | undefined;
  timeoutMs?: string | undefined;
  context?: string | undefined;
};

function positiveInteger(
  value: string | undefined,
  name: string,
): Result<number | undefined, RrFailure> {
  if (value === undefined) return Result.ok(undefined);
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Result.ok(parsed)
    : Result.err(
        new UsageRefused({ message: `--${name} must be a positive integer` }),
      );
}

function validateNonEmpty(
  values: string[] | undefined,
  name: string,
): UsageRefused | undefined {
  return values?.some((value) => value === "") === true
    ? new UsageRefused({ message: `--${name} requires a value` })
    : undefined;
}

function validateSearchFlags(
  raw: RawSearchFlags,
): Result<SearchFlags, RrFailure> {
  const empty =
    validateNonEmpty(raw.query, "query") ??
    validateNonEmpty(raw.path, "path") ??
    validateNonEmpty(raw.lang, "lang") ??
    validateNonEmpty(raw.glob, "glob");
  if (empty !== undefined) return Result.err(empty);
  if (raw.project === "")
    return Result.err(
      new UsageRefused({ message: "--project requires a value" }),
    );
  const limit = positiveInteger(raw.limit, "limit");
  if (limit.isErr()) return Result.err(limit.error);
  const timeoutMs = positiveInteger(raw.timeoutMs, "timeout-ms");
  if (timeoutMs.isErr()) return Result.err(timeoutMs.error);
  const context = positiveInteger(raw.context, "context");
  if (context.isErr()) return Result.err(context.error);
  return Result.ok({
    ...raw,
    limit: limit.value,
    timeoutMs: timeoutMs.value,
    context: context.value,
  });
}

function queryFlag() {
  return {
    // `as const` marks this a fixed 1-element tuple (cleye's FlagType wants `readonly
    // [TypeFunction]` for a repeatable flag), not a variable-length array -- without it TS infers
    // a plain mutable array type, which a tuple type can never accept.
    query: {
      type: [rawString] as const,
      alias: "q",
      default: () => [],
    },
  };
}

function pathFlag() {
  return {
    path: {
      type: [rawString] as const,
      alias: "p",
      default: () => [],
    },
  };
}

// ccc's own language names (the values ccc stores in its index's `language` partition), passed to
// `ccc search` / `ccc grep` unchanged: rr keeps no list of them. Repeated values are ccc's to accept.
function langFlag() {
  return {
    lang: {
      type: [rawString] as const,
      default: () => [],
    },
  };
}

function projectFlag() {
  return { project: rawString };
}

function globFlag() {
  return {
    glob: {
      type: [rawString] as const,
      alias: "g",
      default: () => [],
    },
  };
}

function timeoutFlag() {
  return { timeoutMs: rawString };
}

function rgSearchFlags() {
  return {
    ignoreCase: { type: Boolean, alias: "i" },
    hidden: Boolean,
    context: rawString,
    filesWithMatches: Boolean,
    count: Boolean,
    limit: rawString,
    // See rgFlags()'s own comment for what these do and do NOT fix (a wrap-tolerant query is
    // still the caller's job; this only lifts rg's per-line restriction so that query can work).
    multiline: Boolean,
    multilineDotall: Boolean,
  };
}

async function runRoute(
  rawRoute: Route,
  values: SearchFlags,
): Promise<Result<number, RrFailure>> {
  const queries = values.query ?? [];
  const paths = values.path ?? [];
  const timeoutMs = values.timeoutMs ?? 120_000;
  if (values.refresh === true)
    return Result.err(
      new UsageRefused({
        message:
          "--refresh cannot bypass admission; run rr index --plan, then rr index",
      }),
    );
  const project = await targetProject(
    values.project,
    rawRoute === "literal" || rawRoute === "exhaustive" || rawRoute === "files",
  );
  if (project.isErr()) return Result.err(project.error);
  const cwd = project.value;
  if (rawRoute === "symbol") {
    const symbol = exactlyOneQuery(rawRoute, queries);
    if (symbol.isErr()) return Result.err(symbol.error);
    process.stderr.write(
      `FATAL: route=symbol belongs to Serena, not shell search; ` +
        `use Serena definitions/references for '${symbol.value}'\n`,
    );
    return Result.ok(2);
  }
  if (rawRoute === "concept") {
    const query = exactlyOneQuery(rawRoute, queries);
    if (query.isErr()) return Result.err(query.error);
    const pathCount = atMostOnePath(rawRoute, paths);
    if (pathCount.isErr()) return Result.err(pathCount.error);
    return runCccSearch(
      rawRoute,
      queries,
      paths[0],
      values.lang ?? [],
      values.limit ?? 8,
      timeoutMs,
      cwd,
      values.project !== undefined,
      values.json ?? false,
    );
  }
  if (rawRoute === "battery") {
    if (queries.length < 3 || queries.some((query) => query.trim() === "")) {
      return Result.err(
        new UsageRefused({
          message: "battery requires at least 3 non-empty --query values",
        }),
      );
    }
    const pathCount = atMostOnePath(rawRoute, paths);
    if (pathCount.isErr()) return Result.err(pathCount.error);
    return runCccSearch(
      rawRoute,
      queries,
      paths[0],
      values.lang ?? [],
      values.limit ?? 8,
      timeoutMs,
      cwd,
      values.project !== undefined,
      values.json ?? false,
    );
  }
  if (rawRoute === "structural") {
    const query = exactlyOneQuery(rawRoute, queries);
    if (query.isErr()) return Result.err(query.error);
    const pathCount = atMostOnePath(rawRoute, paths);
    if (pathCount.isErr()) return Result.err(pathCount.error);
    return runCccGrep(query.value, paths[0], values.lang ?? [], timeoutMs, cwd);
  }
  if (rawRoute === "files") {
    return runRg(
      rawRoute,
      undefined,
      paths.length > 0 ? paths : ["."],
      values,
      timeoutMs,
      cwd,
    );
  }
  // rawRoute is now narrowed to "literal" | "exhaustive" — the two remaining Route members.
  const query = exactlyOneQuery(rawRoute, queries);
  if (query.isErr()) return Result.err(query.error);
  return runRg(
    rawRoute,
    query.value,
    paths.length > 0 ? paths : ["."],
    values,
    timeoutMs,
    cwd,
  );
}

async function runRouteCommand(
  route: Route,
  positionals: readonly string[],
  flags: RawSearchFlags,
): Promise<Result<number, RrFailure>> {
  const validated = validateSearchFlags(
    withPositionals(route, positionals, flags),
  );
  if (validated.isErr()) return Result.err(validated.error);
  return runRoute(route, validated.value);
}

// grep's order: `rr text 'x' src lib` = `rr text --query 'x' --path src --path lib`. Without
// --query the first positional is the query and the rest are paths; with --query every positional
// is a path. `files` takes globs. `absent` takes only -q (it needs several queries).
function withPositionals(
  route: Route,
  positionals: readonly string[],
  flags: RawSearchFlags,
): RawSearchFlags {
  if (positionals.length === 0) return flags;
  if (route === "files")
    return { ...flags, glob: [...(flags.glob ?? []), ...positionals] };
  const hasQuery = (flags.query ?? []).length > 0;
  const [first, ...rest] = positionals;
  const query = hasQuery || first === undefined ? (flags.query ?? []) : [first];
  const paths = hasQuery ? positionals : rest;
  return { ...flags, query, path: [...(flags.path ?? []), ...paths] };
}

// One `command()` call per flag shape, each with its flags as a fresh object literal written
// inside that call. Both halves are load-bearing, measured 2026-09-23 by attempting collapses:
//   - a literal gets an implicit index signature synthesized where cleye's `Flags` (a
//     string-index-signature type) checks it; a variable holding the same value does not
//     ("index signature missing");
//   - cleye infers a DIFFERENT flags type per call, and that per-call inference is what makes
//     `parsed.flags` assignable to SearchFlags. One `Record<Route, Flags>` table, or one variable
//     assigned from branches, collapses every route to a generic `Flags` and fails at the
//     callback: TS2559 "Type '{ [x: string]: unknown; help: boolean | undefined; }' has no
//     properties in common with type 'SearchFlags'".
// A single command() whose `flags:` picked a branch by nested ternary satisfied both, but nested
// ternaries are banned repo-wide; separate calls satisfy both without one. Do not "fix" a type
// error here with `as` or `@ts-expect-error`: that trades a real guarantee for a cosmetic one.
function routeCommand(route: Route) {
  if (route === "concept" || route === "battery") {
    return command(
      {
        name: PRIMARY[route],
        ...aliasOf(route),
        parameters: [],
        strictFlags: true,

        help: { description: DESCRIBE[route] },
        flags: {
          ...queryFlag(),
          ...pathFlag(),
          ...langFlag(),
          ...projectFlag(),
          limit: rawString,
          ...timeoutFlag(),
          refresh: Boolean,
          json: Boolean,
        },
      },
      (parsed) => recordResult(runRouteCommand(route, parsed._, parsed.flags)),
    );
  }
  if (route === "literal" || route === "exhaustive") {
    return command(
      {
        name: PRIMARY[route],
        ...aliasOf(route),
        parameters: [],
        strictFlags: true,

        help: { description: DESCRIBE[route] },
        flags: {
          ...queryFlag(),
          ...pathFlag(),
          ...projectFlag(),
          ...globFlag(),
          ...timeoutFlag(),
          ...rgSearchFlags(),
        },
      },
      (parsed) => recordResult(runRouteCommand(route, parsed._, parsed.flags)),
    );
  }
  if (route === "files") {
    return command(
      {
        name: PRIMARY[route],
        ...aliasOf(route),
        parameters: [],
        strictFlags: true,

        help: { description: DESCRIBE[route] },
        flags: {
          ...pathFlag(),
          ...projectFlag(),
          ...globFlag(),
          ...timeoutFlag(),
          hidden: Boolean,
        },
      },
      (parsed) => recordResult(runRouteCommand(route, parsed._, parsed.flags)),
    );
  }
  if (route === "structural") {
    return command(
      {
        name: PRIMARY[route],
        ...aliasOf(route),
        parameters: [],
        strictFlags: true,

        help: { description: DESCRIBE[route] },
        flags: {
          ...queryFlag(),
          ...pathFlag(),
          ...langFlag(),
          ...projectFlag(),
          ...timeoutFlag(),
        },
      },
      (parsed) => recordResult(runRouteCommand(route, parsed._, parsed.flags)),
    );
  }
  return command(
    {
      name: PRIMARY[route],
      ...aliasOf(route),
      parameters: [],
      strictFlags: true,

      help: { description: DESCRIBE[route] },
      flags: { ...queryFlag(), ...timeoutFlag() },
    },
    (parsed) => recordResult(runRouteCommand(route, parsed._, parsed.flags)),
  );
}

// Exit 0 = at least one definition matches (strong or likely); 1 = NO_DEFINITION (the nearest
// candidates are printed, labelled as non-matches); 2 = usage / not a ccc project.
async function runDefinition(
  query: string,
  limit: number,
  cwd: string,
  json: boolean,
): Promise<Result<number, RrFailure>> {
  const resolution = await resolveRegisteredProject(cwd);
  const project = resolution?.project;
  if (resolution === null || project === undefined || project === "") {
    return Result.err(
      new SearchFailed({
        message: `definition requested, but ${cwd} is not inside a ccc-registered project`,
      }),
    );
  }
  if (resolution.workspace !== null) backingIndexNote(project);
  const freshness = await catchUpIndex(project, "exists");
  if (freshness.isErr()) return Result.err(freshness.error);
  if (freshness.value.status === "stale") {
    await writeNoIndexDiagnostic(
      "exists",
      project,
      freshness.value.message,
      json,
    );
    return Result.ok(3);
  }
  const answer = await findDefinitions(project, query, limit);
  if (answer.isErr()) return Result.err(answer.error);
  const a = answer.value;
  const cards = await Promise.all(
    a.cards.map(async (card) => ({
      ...card,
      file: await mapBackingResultPaths(
        card.file,
        project,
        resolution.workspace,
      ),
    })),
  );
  for (const n of a.notes) process.stderr.write(`NOTE: ${n}\n`);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ...a, cards: cards.map(({ body: _b, ...c }) => c) })}\n`,
    );
    return Result.ok(a.strength === "none" ? 1 : 0);
  }
  process.stderr.write(
    `ROUTE: definition -> catalog (${a.catalogSize} definitions)${a.reranked ? ` + judge=${a.judge}` : ""} project=${project}\n`,
  );
  if (cards.length > 0)
    process.stdout.write(`${renderCards({ ...a, cards })}\n`);
  if (a.strength === "unranked") {
    process.stdout.write(
      "RESULT: UNRANKED route=definition; the reranker was unavailable (see NOTE), so the cards are in " +
        "embedding order and NOTHING is judged a match or an absence. Read the cards yourself, or retry.\n",
    );
    return Result.ok(0);
  }
  if (a.strength === "none") {
    process.stdout.write(
      `RESULT: NO_DEFINITION route=definition best=${a.best.toFixed(2)}; the candidates above are the nearest, ` +
        "NOT matches. Searched definitions (functions, types) only: an inline snippet or a script body " +
        "is not covered — `concept` searches everything.\n",
    );
    return Result.ok(1);
  }
  process.stdout.write(
    `RESULT: PASS route=definition status=fresh strength=${a.strength} best=${a.best.toFixed(2)} ` +
      `judge=${a.judge} (strong: the same function; likely: read it before writing a new one)\n`,
  );
  return Result.ok(0);
}

function definitionCommand() {
  return command(
    {
      name: "exists",
      alias: ["definition"],
      parameters: [],
      strictFlags: true,

      help: {
        description:
          "Before writing a function: does one that does this already EXIST? Describe the behaviour " +
          "in English or Japanese, not the name: rr exists 'add Int16 values without wrapping'. " +
          "Prints a few cards (name, signature, location, first doc line) or NO_DEFINITION.",
      },
      flags: {
        ...queryFlag(),
        ...projectFlag(),
        limit: rawString,
        json: Boolean,
      },
    },
    async (parsed) => {
      // `rr exists '<what it does>'` = `rr exists --query '<what it does>'`.
      const query = exactlyOneQuery("exists", [
        ...parsed.flags.query,
        ...parsed._,
      ]);
      if (query.isErr()) {
        commandResult = Result.err(query.error);
        return;
      }
      const limit = positiveInteger(parsed.flags.limit, "limit");
      if (limit.isErr()) {
        commandResult = Result.err(limit.error);
        return;
      }
      const project = await targetProject(parsed.flags.project, false);
      if (project.isErr()) {
        commandResult = Result.err(project.error);
        return;
      }
      commandResult = await runDefinition(
        query.value,
        limit.value ?? 5,
        project.value,
        parsed.flags.json ?? false,
      );
    },
  );
}

function indexCommand() {
  return command(
    {
      name: "index",
      parameters: [],
      flags: {
        ...timeoutFlag(),
        detach: Boolean,
        status: Boolean,
        plan: Boolean,
        init: Boolean,
        acceptPlan: Boolean,
      },
      strictFlags: true,

      help: {
        description:
          "Run 'ccc index' and, on success, record the freshness watermark at the resulting HEAD.",
      },
    },
    async (parsed) => {
      if (parsed._.length > 0) {
        commandResult = Result.err(
          new UsageRefused({
            message: `unexpected positional arguments: ${parsed._.join(" ")}`,
          }),
        );
        return;
      }
      if (parsed.flags.detach === true && parsed.flags.status === true) {
        commandResult = Result.err(
          new UsageRefused({
            message: "--detach and --status are mutually exclusive",
          }),
        );
        return;
      }
      if (
        (parsed.flags.plan === true &&
          (parsed.flags.detach === true ||
            parsed.flags.status === true ||
            parsed.flags.acceptPlan === true)) ||
        (parsed.flags.status === true && parsed.flags.acceptPlan === true)
      ) {
        commandResult = Result.err(
          new UsageRefused({
            message:
              "--plan requires a read-only foreground invocation; --accept-plan cannot be combined with --plan or --status",
          }),
        );
        return;
      }
      if (parsed.flags.init === true) {
        const others = [
          parsed.flags.detach,
          parsed.flags.status,
          parsed.flags.plan,
          parsed.flags.acceptPlan,
        ].some((flag) => flag === true);
        commandResult = others
          ? Result.err(
              new UsageRefused({
                message: "--init registers only; run it alone",
              }),
            )
          : await runIndexInit();
        return;
      }
      if (parsed.flags.status === true) {
        commandResult = await runIndexStatus();
        return;
      }
      const timeout = positiveInteger(parsed.flags.timeoutMs, "timeout-ms");
      if (timeout.isErr()) {
        commandResult = Result.err(timeout.error);
        return;
      }
      const indexResult = await runIndexWrapper(
        timeout.value ?? 600_000,
        parsed.flags.detach === true ? "detach" : "wait",
        {
          plan: parsed.flags.plan === true,
          acceptPlan: parsed.flags.acceptPlan === true,
        },
      );
      if (indexResult.isErr()) {
        commandResult = Result.err(indexResult.error);
        return;
      }
      commandResult = indexResult.map((outcome) => outcome.exitCode);
      // Only a completed index admits post-index work. In particular, a successful
      // read-only plan also exits zero, but must never build or index the catalog.
      if (indexResult.value.kind !== "indexed") return;
      const admitted = indexResult.value;
      // Warm the definition catalog too, so the first `definition` query after an index does not
      // pay the build. Its failure is reported, never turned into an index failure.
      {
        const notes: string[] = [];
        const warmed = await Result.tryPromise({
          try: () => refreshCatalog(admitted.project, notes, admitted.backend),
          catch: failedAs(CatalogFailed),
        });
        for (const n of notes) process.stderr.write(`NOTE: ${n}\n`);
        warmed.match({
          ok: (result) => {
            if (result.isErr())
              process.stderr.write(
                `NOTE: definition catalog not refreshed: Error: ${result.error.message}; retry the root's admitted indexing operation to refresh the catalog\n`,
              );
          },
          err: (error) => {
            process.stderr.write(
              `NOTE: definition catalog not refreshed: Error: ${error.message}; retry the root's admitted indexing operation to refresh the catalog\n`,
            );
          },
        });
      }
    },
  );
}

async function main(): Promise<Result<number, RrFailure>> {
  const dbEnv = await declaredDbEnv();
  if (dbEnv.isErr()) return Result.err(dbEnv.error);
  process.env[MAPPING_ENV] = dbEnv.value[MAPPING_ENV];
  commandResult = Result.ok(0);
  const argv = normalizeNegativeNumericValues(process.argv.slice(2));
  if (rejectUnknownIndexFlags(argv) || rejectNestedVersion(argv))
    return Result.ok(1);
  const missing = missingFlagValue(argv);
  if (missing !== undefined) return Result.err(missing);
  await cli(
    {
      name: "repo-retrieve",
      version: pkg.version,
      parameters: ["[route]"],
      strictFlags: true,

      help: {
        description:
          "Declare a repository-search shape and route it to ccc, rg, or Serena.",
      },
      commands: [
        ...ROUTES.map((route) => routeCommand(route)),
        definitionCommand(),
        rootsCommand(),
        indexCommand(),
      ],
    },
    (parsed) => {
      if (parsed._.route === undefined) {
        commandResult = Result.err(
          new UsageRefused({ message: "missing route" }),
        );
      } else {
        commandResult = Result.err(
          new UsageRefused({ message: `unknown route '${parsed._.route}'` }),
        );
      }
    },
    argv,
  );
  if (commandResult.isErr()) return commandResult;
  if (typeof process.exitCode === "number") return Result.ok(process.exitCode);
  return Result.ok(commandResult.value);
}

const ErrnoSchema = z.object({ code: z.string() });

class RouteNotRun extends TaggedError("RouteNotRun")<{
  message: string;
}> {}

if (import.meta.main) {
  // Bun reports a closed stdout pipe as a stream error after write() returns, so a
  // try/catch around the RESULT write cannot catch `repo-retrieve files | head -3`.
  // The consumer chose to stop reading; no further result can be delivered.
  process.stdout.on("error", (error) => {
    if (ErrnoSchema.safeParse(error).data?.code === "EPIPE") process.exit(0);
    const message =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
  const execution = await Result.tryPromise({
    try: main,
    catch: (cause: unknown) =>
      new RouteNotRun({ message: errorMessage(cause) }),
  });
  execution.match({
    ok: (result) => {
      result.match({
        // exit, not exitCode: a stopped ccc client or a timed-out child can still hold a pipe open.
        ok: (code) => {
          process.exit(code);
        },
        err: (error) => {
          process.stderr.write(
            `FATAL: ${error.message}\n` +
              "Run 'repo-retrieve --help' for usage.\n",
          );
          process.exitCode = 2;
        },
      });
    },
    err: (error) => {
      process.stderr.write(
        `FATAL: ${error.message}\nRun 'repo-retrieve --help' for usage.\n`,
      );
      process.exitCode = 2;
    },
  });
}
