import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "@dotfiles/shared/src/zod.ts";
import pkg from "#root/package.json" with { type: "json" };
import { decodedJson } from "@dotfiles/hooks/tests/decode.ts";
import { waitForIndexChild } from "#src/ccc-index.ts";
import { cccSearchPath, escapeGlobLiteral } from "#src/ccc-search-path.ts";

// Isolation startup belongs to the fixture budget; behavior deadlines keep
// their own explicit elapsed assertions.
setDefaultTimeout(20_000);
afterAll(() => {
  setDefaultTimeout(5_000);
});

const ROUTER = join(import.meta.dir, "..", "src", "repo-retrieve.ts");
const COMPATIBILITY_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "agents",
  "claude",
  "hooks",
  "repo-retrieve.ts",
);

const WrittenWatermarkSchema = z.object({
  head: z.string().nullable(),
  source: z.string(),
});

describe("index progress waiting", () => {
  test("a child settled during sampling keeps its own exit status even when the budget expires", async () => {
    const result = await waitForIndexChild(Promise.resolve(125), 600_000, {
      now: () => 0,
      sleep: () => Promise.resolve(),
      sample: () => Promise.resolve("idle"),
      overBudget: () => true,
    });
    expect(result).toEqual({ exitCode: 125, origin: "ccc" });
  });

  test("a fake daemon advancing for 360 seconds does not hit the stall timeout", async () => {
    let now = 0;
    let finish: ((code: number) => void) | undefined;
    const childExit = new Promise<number>((resolve) => {
      finish = resolve;
    });
    let samples = 0;
    const result = await waitForIndexChild(childExit, 600_000, {
      now: () => now,
      sleep: (milliseconds) => {
        now += milliseconds;
        if (now % 60_000 === 0) samples += 1;
        if (now === 360_000) finish?.(0);
        return Promise.resolve();
      },
      sample: () =>
        Promise.resolve(`Indexing in progress: ${samples} files listed`),
    });
    expect(now).toBe(360_000);
    expect(result).toEqual({ exitCode: 0, origin: "ccc" });
  });

  test("an indexing state with no counter or output advance reaches the stall timeout", async () => {
    let now = 0;
    const result = await waitForIndexChild(
      new Promise<number>(() => {}),
      3_000,
      {
        now: () => now,
        sleep: (milliseconds) => {
          now += milliseconds;
          return Promise.resolve();
        },
        sample: () => Promise.resolve("project [indexing]"),
      },
    );
    expect(now).toBe(3_000);
    expect(result).toEqual({ exitCode: 124, origin: "stall" });
  });
});

// The watermark file `index` wrote, parsed — an unparseable file fails the test loudly.
function readWrittenWatermark(dir: string) {
  return decodedJson(
    WrittenWatermarkSchema,
    readFileSync(watermarkFilePath(dir), "utf8"),
  );
}

function tempDir(prefix: string): string {
  // Canonical (macOS: /var is /private/var): the CLI and its children see resolved paths.
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function registerProject(): string {
  const dir = tempDir("repo-retrieve-project-");
  mkdirSync(join(dir, ".cocoindex_code"), { recursive: true });
  writeFileSync(
    join(dir, ".cocoindex_code", "settings.yml"),
    "include_patterns: []\n",
  );
  return dir;
}

function gitCmd(dir: string, args: string[]): string {
  const result = spawnSync(
    "git",
    ["-C", dir, "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(0);
  return result.stdout;
}

// A registered project that is ALSO a real git repo with one commit — the freshness watermark
// gate compares against `git rev-parse HEAD`, which registerProject() alone cannot exercise
// (it never runs `git init`, so gitHead() returns null).
function registerGitProject(): { dir: string; head: string } {
  const dir = registerProject();
  gitCmd(dir, ["init", "-q"]);
  gitCmd(dir, ["config", "user.email", "repo-retrieve-test@example.com"]);
  gitCmd(dir, ["config", "user.name", "repo-retrieve-test"]);
  gitCmd(dir, ["add", "-A"]);
  gitCmd(dir, ["commit", "-q", "-m", "init"]);
  return { dir, head: gitCmd(dir, ["rev-parse", "HEAD"]).trim() };
}

function watermarkFilePath(dir: string): string {
  return join(dir, ".cocoindex_code", "INDEXED_AT");
}

function writeWatermarkFile(
  dir: string,
  value: {
    head: string | null;
    indexedAt?: string;
    source?: string;
  },
): void {
  writeFileSync(
    watermarkFilePath(dir),
    `${JSON.stringify(
      {
        indexedAt: Temporal.Now.instant().toString({
          fractionalSecondDigits: 3,
        }),
        source: "index",
        ...value,
      },
      null,
      2,
    )}\n`,
  );
}

// A git project whose watermark is ALREADY fresh at its current HEAD — the setup most tests below
// actually want (they are exercising something else: a flag, a timeout, an error path) and would
// otherwise trip on the freshness gate before ever reaching it. Only tests that are exercising the
// freshness gate ITSELF use registerGitProject()/registerProject() directly.
function registerFreshGitProject(): { dir: string; head: string } {
  const { dir, head } = registerGitProject();
  plantIndexArtifact(dir);
  writeWatermarkFile(dir, { head });
  return { dir, head };
}

function jjWorkspace(backing: string): string {
  const workspace = tempDir("repo-retrieve-jj-workspace-");
  const store = join(backing, ".jj", "repo", "store");
  mkdirSync(store, { recursive: true });
  mkdirSync(join(workspace, ".jj"));
  writeFileSync(join(workspace, ".jj", "repo"), store);
  return workspace;
}

// Plants a real, non-empty file under .cocoindex_code/ that hasIndexArtifacts() (in
// ccc-index.ts) will see as "an index exists" — the filesystem-level stand-in for a real `ccc
// index` run. Needed by any test that hand-writes a watermark via writeWatermarkFile() instead of
// going through the real `index` route (whose fake `ccc index` in fakeTools() below plants its
// own artifact), since checkIndexFreshness now refuses a matching watermark with nothing backing
// it on disk.
function plantIndexArtifact(dir: string): void {
  writeFileSync(
    join(dir, ".cocoindex_code", "fake_target.db"),
    "fake index bytes",
  );
}

function fakeTools(): { bin: string; log: string } {
  const bin = tempDir("repo-retrieve-bin-");
  const log = join(tmpdir(), `repo-retrieve-${crypto.randomUUID()}.log`);
  // Protocol stub for the planner; installed-matcher coverage lives in index-plan.test.ts.
  const python = join(bin, "python");
  writeFileSync(
    python,
    `#!/bin/sh
case "$1" in
  */ccc_defs.py) if [ -n "\${FAKE_DEFS_FILE:-}" ]; then cp "$FAKE_DEFS_FILE" "$3"; exit 0; fi ;;
  */ccc_plan.py) if [ -n "\${FAKE_PLAN_TRACE:-}" ]; then printf 'planner %s\n' "$*" >> "$FAKE_SEARCH_LOG"; fi; if [ "\${3:-}" = --validate-excludes ]; then printf '[]'; elif [ -n "\${FAKE_PLAN_FILE:-}" ]; then cat "$FAKE_PLAN_FILE"; fi; exit 0 ;;
  */ccc_scope.py) if [ -n "\${FAKE_SCOPE_RESULT:-}" ]; then printf '%s' "$FAKE_SCOPE_RESULT"; exit 0; fi; exit 1 ;;
esac
exec /bin/sh "$@"
`,
  );
  chmodSync(python, 0o755);
  for (const name of ["ccc", "rg"]) {
    const path = join(bin, name);
    writeFileSync(
      path,
      `#!/bin/sh
${name === "ccc" ? "# // dotfiles:ccc-index-entry" : ""}
printf '%s\\n' '${name} '"$*" >> "$FAKE_SEARCH_LOG"
if [ "${name}" = ccc ] && [ "$1" = index ] && [ -n "\${FAKE_INDEX_TRACE:-}" ]; then
  printf '%s %s\\n' "$0" "$PWD" >> "$FAKE_INDEX_TRACE"
  if [ -n "\${FAKE_FAIL_CATALOG:-}" ] && [ "$PWD" != "$FAKE_ROOT" ]; then printf 'stub catalog failure\\n' >&2; exit 7; fi
fi
if [ "${name}" = ccc ] && [ "$1" = daemon ] && [ "$2" = status ]; then
if [ -n "\${FAKE_CCC_EMPTY_STATUS:-}" ]; then printf '%s\\n' "$FAKE_CCC_EMPTY_STATUS"; exit 0; fi
if [ -n "\${FAKE_CCC_PROJECTS:-}" ]; then printf 'Projects:\n%s\n' "$FAKE_CCC_PROJECTS"; exit 0; fi
sleep "\${FAKE_CCC_STATUS_SLEEP_SECONDS:-0}"
if [ -f "$FAKE_SEARCH_LOG.search-started" ]; then sleep "\${FAKE_CCC_STATUS_SLEEP_AFTER_SEARCH_SECONDS:-0}"; fi
if [ "\${FAKE_CCC_DAEMON_DOWN:-0}" = 1 ]; then
    printf 'daemon unavailable\n' >&2
    exit 1
fi
if [ -n "\${FAKE_CCC_OTHER_INDEXING:-}" ]; then printf 'Projects:\\n  %s [indexing]\\n' "$FAKE_CCC_OTHER_INDEXING"; fi
if [ "\${FAKE_CCC_INDEXING:-0}" = 1 ] || { [ "\${FAKE_CCC_INDEXING_AFTER_SEARCH:-0}" = 1 ] && [ -f "$FAKE_SEARCH_LOG.search-started" ]; }; then
    printf 'Projects:\\n  %s [indexing]\\n' "$PWD"
    if [ "\${FAKE_CCC_DAEMON_STATUS_PROGRESS:-1}" = 1 ]; then printf 'Indexing in progress: 18 files listed | 7 added, 0 deleted, 0 reprocessed, 0 unchanged\\n'; fi
  else
    printf 'Projects:\\n%s [idle]\\n' "$PWD"
  fi
  exit 0
fi
if [ -n "\${FAKE_SEARCH_EXPECT_CWD:-}" ] && [ "$(pwd -P)" != "$(cd "$FAKE_SEARCH_EXPECT_CWD" && pwd -P)" ]; then exit 9; fi
if [ "${name}" = ccc ] && [ "$1" = status ]; then
  printf 'Indexing in progress: 18 files listed | 7 added, 0 deleted, 0 reprocessed, 0 unchanged\\n'
  if [ "\${FAKE_CCC_CHUNK_DELTA:-0}" = 1 ]; then
    if [ -f "$PWD/.cocoindex_code/fake_target.db" ]; then printf 'Chunks: 10530\\n'; else printf 'Chunks: 10516\\n'; fi
  fi
  exit 0
fi
if [ "${name}" = ccc ] && [ "$1" = index ] && [ "\${FAKE_CCC_MUTATE_GIT_DURING_INDEX:-0}" = 1 ]; then
  # A real file, not --allow-empty: an empty commit changes nothing in scope, and index
  # rightly certifies across it (ccc-scope.ts).
  echo raced >> "$PWD/raced.md" && git -C "$PWD" add raced.md && git -C "$PWD" -c commit.gpgsign=false commit -q -m "raced structural mutation" >/dev/null 2>&1
fi
if [ "${name}" = ccc ] && [ "$1" = index ]; then
  if [ -n "\${FAKE_CCC_STDERR:-}" ]; then printf '%s\\n' "$FAKE_CCC_STDERR" >&2; fi
  if [ "\${FAKE_CCC_KILL_WORKER:-0}" = 1 ]; then kill -KILL "$PPID"; exit 0; fi
  # Stand-in for the real artifacts a genuine ccc index writes under .cocoindex_code -- lets
  # hasIndexArtifacts() (ccc-index.ts) see a project the router just indexed as non-empty.
  if [ "\${FAKE_CCC_NO_ARTIFACT:-0}" != 1 ]; then touch "$PWD/.cocoindex_code/fake_target.db"; fi
  if [ -n "\${FAKE_CCC_REPLACE_REQUEST:-}" ]; then cat "$FAKE_CCC_REPLACE_REQUEST" > "$PWD/.cocoindex_code/INDEX_REQUEST.json"; fi
fi
if [ "${name}" = ccc ] && [ "$1" = index ] && [ "\${FAKE_CCC_INDEX_SLEEP:-0}" = 1 ]; then exec sleep 2; fi
# A slow but successful index: it still finishes and certifies HEAD, only later.
if [ "${name}" = ccc ] && [ "$1" = index ] && [ -n "\${FAKE_CCC_INDEX_SECONDS:-}" ]; then sleep "$FAKE_CCC_INDEX_SECONDS"; fi
if [ "${name}" = ccc ] && [ "$1" = search ] && [ "\${FAKE_CCC_INDEXING_AFTER_SEARCH:-0}" = 1 ]; then touch "$FAKE_SEARCH_LOG.search-started"; fi
if [ "${name}" = ccc ] && [ "$1" = search ] && [ -n "\${FAKE_CCC_SEARCH_SLEEP_SECONDS:-}" ]; then exec sleep "$FAKE_CCC_SEARCH_SLEEP_SECONDS"; fi
# The real ccc is a wrapper that spawns a backend: the backend, not the wrapper, answers late and
# owns stdout. SIGTERM to the wrapper alone leaves it running (see "search timeout reaches the backend").
if [ "${name}" = ccc ] && [ "$1" = search ] && [ -n "\${FAKE_CCC_SEARCH_BACKEND_SECONDS:-}" ]; then
  sh -c 'sleep "$1"; printf "%s\\n" "--- Result 1 (score: 0.9) ---"' backend "$FAKE_CCC_SEARCH_BACKEND_SECONDS" &
  printf '%s\\n' "$!" > "$FAKE_CCC_BACKEND_PIDFILE"
  wait
  exit 0
fi
if [ "${name}" = ccc ] && [ "\${FAKE_CCC_SLEEP:-0}" = 1 ]; then exec sleep 2; fi
if [ "${name}" = rg ] && [ "\${FAKE_RG_THREE_LINES:-0}" = 1 ]; then
  printf '%s\\n' first second third
  sleep 0.1
  exit 0
fi
if [ "${name}" = rg ] && [ "\${FAKE_RG_RESULT:-0}" = 1 ]; then printf '%s\\n' 'example.txt:1:needle'; fi
if [ "${name}" = ccc ] && [ "\${FAKE_SEARCH_NOISE:-0}" = 1 ]; then printf '%s\\n' 'Indexing: 10 files listed | error: 0'; fi
if [ "${name}" = ccc ] && [ "$1" = grep ]; then
  if [ "\${FAKE_SEARCH_EMPTY:-0}" = 1 ]; then
    if [ "\${FAKE_CCC_GREP_BLANK:-0}" = 1 ]; then
      : # print nothing at all -- the defensive, not-observed-on-real-ccc empty-stdout branch
    else
      printf '%s\\n' 'No matches found.'
    fi
  elif [ "\${FAKE_CCC_GREP_SPOOF:-0}" = 1 ]; then
    printf '%s\\n' 'decoy.js' '1| const msg = "No matches found.";'
  else
    printf '%s\\n' 'fake_match.ts'
    printf '%s\\n' ' 1| fake matched line'
  fi
  exit "\${FAKE_SEARCH_EXIT:-0}"
fi
# \`ccc search --json\` is the path-less KNN call of \`rr about --path\`: it answers with JSON rows.
#   FAKE_CCC_KNN_PATHS=a,b,c  rows with exactly those file paths (fewer than --limit: the corpus is exhausted)
#   FAKE_CCC_FORCE_FALLBACK=1 exactly --limit rows, all outside any path, so the KNN rounds never
#                             finish and rr must fall back to the full-scan --path call
#   FAKE_SEARCH_EMPTY=1       no rows
#   otherwise                 one row
if [ "${name}" = ccc ] && [ "$1" = search ]; then
  case " $* " in *" --json "*)
    limit=8; previous=""
    for argument in "$@"; do
      if [ "$previous" = --limit ]; then limit="$argument"; fi
      previous="$argument"
    done
    if [ "\${FAKE_SEARCH_EMPTY:-0}" = 1 ]; then count=0
    elif [ -n "\${FAKE_CCC_KNN_PATHS:-}" ]; then count=-1
    elif [ "\${FAKE_CCC_FORCE_FALLBACK:-0}" = 1 ]; then count="$limit"
    else count=1; fi
    awk -v n="$count" -v list="\${FAKE_CCC_KNN_PATHS:-}" -v one="\${FAKE_CCC_RESULT_FILE:-fake.ts}" -v forced="\${FAKE_CCC_FORCE_FALLBACK:-0}" 'BEGIN {
      if (n < 0) { n = split(list, paths, ",") } else { for (i = 1; i <= n; i++) paths[i] = (forced == 1 ? "decoy/" i ".ts" : one) }
      printf "{\\"success\\":true,\\"results\\":["
      for (i = 1; i <= n; i++) printf "%s{\\"file_path\\":\\"%s\\",\\"language\\":\\"text\\",\\"content\\":\\"chunk %d\\",\\"start_line\\":1,\\"end_line\\":1,\\"score\\":%.9f}", (i > 1 ? "," : ""), paths[i], i, 0.9 - i / 1000000
      printf "],\\"total_returned\\":%d,\\"offset\\":0}\\n", n
    }'
    exit "\${FAKE_SEARCH_EXIT:-0}"
    ;;
  esac
fi
if [ "${name}" = ccc ] && [ "\${FAKE_CCC_REQUIRE_RECURSIVE_DIRECTORY_PATH:-0}" = 1 ] && [ "$1" = search ]; then
  case " $* " in
    *" --path knowledge "*) exit "\${FAKE_SEARCH_EXIT:-0}" ;;
  esac
fi
if [ "${name}" = ccc ] && [ "\${FAKE_CCC_REQUIRE_SINGLE_SPACE_PATH:-0}" = 1 ] && [ "$1" = search ]; then
  if [ "$5" != --path ] || [ "$6" != 'knowledge space/**' ] || [ "\${7:-}" != "" ]; then
    exit "\${FAKE_SEARCH_EXIT:-0}"
  fi
fi
if [ "${name}" = ccc ] && [ "\${FAKE_SEARCH_EMPTY:-0}" != 1 ]; then printf '%s\\n' '--- Result 1 (score: 0.9) ---'; fi
if [ "${name}" = ccc ] && [ "$1" = search ] && [ -n "\${FAKE_CCC_RESULT_FILE:-}" ]; then printf 'File: %s/%s\\n' "$PWD" "$FAKE_CCC_RESULT_FILE"; fi
exit "\${FAKE_SEARCH_EXIT:-0}"
`,
    );
    chmodSync(path, 0o755);
  }
  const backend = join(bin, "ccc-backend");
  writeFileSync(
    backend,
    readFileSync(join(bin, "ccc"), "utf8").replace("#!/bin/sh", `#!${python}`),
  );
  chmodSync(backend, 0o755);
  const git = Bun.which("git");
  if (git !== null) {
    const path = join(bin, "git");
    writeFileSync(
      path,
      `#!/bin/sh
case " $* " in *" fetch "*) exit 99 ;; esac
case "$*" in *refs/remotes/origin/alpha*) [ "\${GIT_NO_LAZY_FETCH:-}" = 1 ] || exit 99 ;; esac
for argument in "$@"; do
  if [ "$argument" = rev-parse ]; then sleep "\${FAKE_GIT_HEAD_SLEEP_SECONDS:-0}"; break; fi
done
exec '${git.replaceAll("'", "'\\''")}' "$@"
`,
    );
    chmodSync(path, 0o755);
  }
  return { bin, log };
}

function run(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
  timeout = 10_000,
): { code: number | null; stdout: string; stderr: string; log: string } {
  const tools = fakeTools();
  const result = spawnSync(process.execPath, [ROUTER, ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    env: {
      ...process.env,
      PATH: `${tools.bin}:${process.env["PATH"] ?? ""}`,
      FAKE_SEARCH_LOG: tools.log,
      // Fixtures own their index data instead of inheriting the host cache map.
      COCOINDEX_CODE_DB_PATH_MAPPING: "",
      // Most tests pin the freshness gate without depending on a live ccc installation.
      REPO_RETRIEVE_AUTO_INDEX: "0",
      // These tests pin the refusal itself; the bounded catch-up wait has its own test.
      REPO_RETRIEVE_CATCH_UP_MS: "0",
      XDG_STATE_HOME: join(tools.bin, "state"),
      XDG_RUNTIME_DIR: join(tools.bin, "runtime"),
      REPO_RETRIEVE_INDEX_WORKER: "0",
      ...(args.includes("--project") &&
      existsSync(
        join(
          args[args.indexOf("--project") + 1] ?? "",
          ".cocoindex_code",
          "settings.yml",
        ),
      )
        ? {
            FAKE_CCC_PROJECTS: `  ${args[args.indexOf("--project") + 1]} [idle]`,
          }
        : {}),
      ...env,
    },
  });
  // Rate samples and runtime deferral state also belong exclusively to this fixture.
  // A rejected invocation need not create the child log.
  const log = existsSync(tools.log) ? readFileSync(tools.log, "utf8") : "";
  return {
    code: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    log,
  };
}

// `rr about --path` asks ccc for a path-less KNN first. A fake that keeps returning --limit rows
// outside the path never lets the rounds finish, so rr reaches the full-scan fallback, where the
// router's normalised glob is handed to ccc as `--path <glob>`.
function runFallback(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): ReturnType<typeof run> {
  return run(cwd, args, { FAKE_CCC_FORCE_FALLBACK: "1", ...env }, 30_000);
}

test("catalog indexing follows root admission and retries a failed unchanged catalog", () => {
  const dir = registerProject();
  const home = tempDir("rr-catalog-home-");
  const trace = join(home, "index.log");
  const defs = join(home, "defs.json");
  writeFileSync(
    defs,
    JSON.stringify({
      files: {
        "a.ts": {
          publics: [],
          records: [
            {
              name: "example",
              kind: "function",
              lang: "typescript",
              file: "a.ts",
              start: 1,
              end: 1,
              signature: "example()",
              doc: "Example.",
              body: "",
              public: true,
            },
          ],
        },
      },
    }),
  );
  const catalog = join(
    home,
    ".cache/repo-retrieve/catalog",
    createHash("sha1").update(dir).digest("hex").slice(0, 16),
  );
  const env = {
    HOME: home,
    FAKE_DEFS_FILE: defs,
    FAKE_INDEX_TRACE: trace,
    FAKE_ROOT: dir,
  };
  const planned = run(dir, ["index", "--plan"], env);
  expect(planned.code).toBe(0);
  expect(existsSync(trace)).toBe(false);
  expect(existsSync(catalog)).toBe(false);
  const failed = run(dir, ["index"], { ...env, FAKE_FAIL_CATALOG: "1" });
  expect(failed.code).toBe(0);
  expect(failed.stderr).toContain("definition catalog not refreshed");
  expect(failed.stderr).toContain("stub catalog failure");
  expect(failed.stderr).not.toContain("run rr index");
  expect(existsSync(join(catalog, "records.json"))).toBe(true);
  expect(existsSync(join(catalog, "index-pending"))).toBe(true);
  const query = run(dir, ["definition", "example"], env);
  expect(query.stderr).toContain("catalog needs refresh");
  expect(readFileSync(trace, "utf8").trim().split("\n")).toHaveLength(2);
  const retry = run(dir, ["index"], env);
  expect(retry.code).toBe(0);
  expect(retry.stderr).toContain("catalog built");
  expect(existsSync(join(catalog, "index-pending"))).toBe(false);
  const calls = readFileSync(trace, "utf8").trim().split("\n");
  expect(calls).toHaveLength(4);
  expect(calls.every((call) => call.includes("/ccc-backend "))).toBe(true);
  expect(calls.map((call) => call.endsWith(catalog))).toEqual([
    false,
    true,
    false,
    true,
  ]);
  const other = registerProject();
  const rejected = run(other, ["definition", "example"], env);
  expect(rejected.stderr).toContain("NO_INDEX");
  expect(readFileSync(trace, "utf8").trim().split("\n")).toHaveLength(4);
});

describe("repo-retrieve route contract", () => {
  for (const status of [
    "No projects loaded.",
    "Daemon version: 0.2.42\nProjects:",
  ]) {
    test(`empty daemon status is degraded and lexical routes remain usable: ${status}`, () => {
      const dir = registerProject();
      const env = { FAKE_CCC_EMPTY_STATUS: status, FAKE_RG_RESULT: "1" };
      for (const route of ["text", "literal", "regex", "exhaustive", "files"]) {
        const args = route === "files" ? [route] : [route, "needle"];
        const result = run(tmpdir(), [...args, "--project", dir], env);
        expect(result.code).toBe(0);
        expect(result.log).toContain("rg ");
        expect(result.stdout).toContain("example.txt:1:needle");
        expect(result.log).not.toContain("ccc daemon status");
        expect(result.stderr).not.toContain("FATAL");
      }
      for (const args of [["roots"], ["roots", "--json"]]) {
        const result = run(tmpdir(), args, env);
        expect(result.code).toBe(0);
        expect(result.stderr).toContain("daemon has no projects loaded");
        expect(result.stderr).not.toContain("FATAL");
      }
      const semantic = run(
        tmpdir(),
        ["about", "needle", "--project", dir],
        env,
      );
      // A registered root named by --project is judged by its index, as without the flag: an
      // empty daemon list is not a reason to refuse it before the freshness check.
      expect(semantic.code).toBe(3);
      expect(semantic.stderr).toContain("NO_INDEX");
      expect(semantic.stderr).not.toContain("did not contain a project list");
    });
  }

  test("lexical explicit project rejects an unregistered root with an empty daemon", () => {
    const dir = tempDir("repo-retrieve-unregistered-");
    const result = run(tmpdir(), ["text", "needle", "--project", dir], {
      FAKE_CCC_EMPTY_STATUS: "No projects loaded.",
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown root");
    expect(result.log).not.toContain("rg ");
  });

  test("tools/repo-retrieve owns the executable router and the compatibility hook path resolves to it", () => {
    expect(existsSync(ROUTER)).toBe(true);
    expect(statSync(ROUTER).mode & 0o111).not.toBe(0);
    expect(realpathSync(COMPATIBILITY_PATH)).toBe(realpathSync(ROUTER));
  });

  test("--version prints the version of this package's package.json", () => {
    const result = run(tmpdir(), ["--version"]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(`rr ${pkg.version}`);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  test.each(["--version", "--bogus"])(
    "index rejects %s before planning, ccc, or watermark writes",
    (flag) => {
      const dir = registerProject();
      const result = run(dir, ["index", flag], { FAKE_PLAN_TRACE: "1" });

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`Error: Unknown flag: ${flag}.`);
      expect(result.stderr).toContain("-h|--help");
      expect(result.stderr).toContain("--timeout-ms");
      expect(result.stderr).toContain("--timeoutMs");
      expect(result.stderr).toContain("--detach");
      expect(result.stderr).toContain("--status");
      expect(result.stderr).toContain("--plan");
      expect(result.stderr).toContain("--accept-plan");
      expect(result.log).toBe("");
      expect(existsSync(watermarkFilePath(dir))).toBe(false);
    },
  );

  test("a nested version flag is not accepted by sibling routes", () => {
    const result = run(registerProject(), [
      "literal",
      "--query",
      "needle",
      "--version",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Unknown flag: --version");
    expect(result.log).toBe("");
  });

  test("concept routes to ccc search without an implicit refresh", () => {
    const { dir } = registerFreshGitProject();
    const result = runFallback(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
      "--path",
      "src/**/*.ts",
      "--limit",
      "5",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("ccc search where authorization is enforced");
    expect(result.log).toContain("--limit 5");
    expect(result.log).toContain("--path src/**/*.ts");
    expect(result.log).not.toContain("--refresh");
    expect(result.stdout).toContain("RESULT: PASS route=concept engine=ccc");
  });

  test("a search timeout while the daemon is reindexing reports BUSY and lexical routes", () => {
    const { dir } = registerFreshGitProject();
    writeFileSync(
      join(dir, ".cocoindex_code", "INDEX_REQUEST.json"),
      `${JSON.stringify({
        head: gitCmd(dir, ["rev-parse", "HEAD"]).trim(),
        pid: 4242,
        requestedAt: Temporal.Now.instant().toString(),
        state: "pending",
      })}\n`,
    );
    const startedAt = performance.now();
    const result = run(
      dir,
      ["about", "--query", "reindex busy handling", "--timeout-ms", "250"],
      { FAKE_CCC_INDEXING: "1", FAKE_CCC_SLEEP: "1" },
    );

    expect(performance.now() - startedAt).toBeLessThan(1_500);
    expect(result.code).toBe(75);
    expect(result.stderr).toContain(
      `daemon busy indexing ${dir}: 18 files listed, 7 added`,
    );
    expect(result.stderr).toContain(
      `RESULT: BUSY route=concept; reindex running for project=${dir} (pid 4242); retry after the index or use lexical routes rr text|regex|files`,
    );
    expect(result.stderr).not.toContain("search child timed out");
    const slowStatus = run(
      dir,
      ["about", "--query", "reindex status busy", "--timeout-ms", "250"],
      { FAKE_CCC_STATUS_SLEEP_SECONDS: "2" },
    );
    expect(slowStatus.code).toBe(75);
    expect(slowStatus.stderr).toContain(
      `RESULT: BUSY route=concept; reindex running for project=${dir} (pid 4242); retry after the index or use lexical routes rr text|regex|files`,
    );
    expect(slowStatus.stderr).not.toContain("search child timed out");
  }, 15_000);

  test("reindex BUSY stays below ten seconds including slow preflight checks", () => {
    const { dir } = registerFreshGitProject();
    const startedAt = performance.now();
    const result = run(
      dir,
      ["about", "--query", "end to end reindex deadline"],
      {
        FAKE_CCC_INDEXING: "1",
        FAKE_GIT_HEAD_SLEEP_SECONDS: "2.5",
        FAKE_CCC_STATUS_SLEEP_SECONDS: "1.5",
        FAKE_CCC_SEARCH_SLEEP_SECONDS: "30",
      },
      12_000,
    );

    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect(result.code).toBe(75);
    expect(result.stderr).toContain("RESULT: BUSY route=concept;");
    expect(result.stderr).toContain(
      "retry after the index or use lexical routes rr text|regex|files",
    );
    expect(result.stderr).not.toContain("search child timed out");
  }, 15_000);

  test("without a reindex, the configured search timeout keeps its normal failure", () => {
    const { dir } = registerFreshGitProject();
    const result = run(
      dir,
      ["about", "--query", "normal timeout behavior", "--timeout-ms", "250"],
      { FAKE_CCC_SLEEP: "1" },
    );

    expect(result.code).toBe(124);
    expect(result.stderr).toContain("search child timed out after 250ms");
    expect(result.stderr).not.toContain("RESULT: BUSY");
  });

  test("search timeout reaches the backend behind the ccc wrapper and returns at the deadline", () => {
    const { dir } = registerFreshGitProject();
    const pidfile = join(tempDir("rr-backend-pid-"), "pid");
    const startedAt = performance.now();
    const result = run(
      dir,
      ["about", "--query", "backend outlives wrapper", "--timeout-ms", "500"],
      {
        FAKE_CCC_SEARCH_BACKEND_SECONDS: "6",
        FAKE_CCC_BACKEND_PIDFILE: pidfile,
      },
    );
    const elapsedMs = performance.now() - startedAt;

    expect(result.code).toBe(124);
    expect(result.stderr).toContain("search child timed out after 500ms");
    // Before the fix rr sat on the backend's open stdout until it finished (~6 s) and then
    // printed its complete hits next to the timeout.
    expect(elapsedMs).toBeLessThan(4_000);
    expect(result.stdout).not.toContain("--- Result 1");
    const backend = Number(readFileSync(pidfile, "utf8").trim());
    expect(Number.isInteger(backend)).toBe(true);
    expect(() => process.kill(backend, 0)).toThrow();
  });

  test("an indexing status observed at timeout classifies the search as BUSY", () => {
    const { dir } = registerFreshGitProject();
    const result = run(
      dir,
      ["about", "--query", "index starts during search", "--timeout-ms", "250"],
      {
        FAKE_CCC_INDEXING_AFTER_SEARCH: "1",
        FAKE_CCC_DAEMON_STATUS_PROGRESS: "0",
        FAKE_CCC_SEARCH_SLEEP_SECONDS: "2",
      },
    );

    expect(result.code).toBe(75);
    expect(result.log.match(/ccc daemon status/gu)).toHaveLength(2);
    expect(result.stderr).toContain(
      `daemon busy indexing ${dir}: 18 files listed, 7 added`,
    );
    expect(result.stderr).toContain("RESULT: BUSY route=concept;");
    expect(result.stderr).toContain(
      "retry after the index or use lexical routes rr text|regex|files",
    );
    expect(result.stderr).not.toContain("search child timed out");
  });

  test("another project's index allows both semantic routes to answer", () => {
    const { dir } = registerFreshGitProject();
    for (const args of [
      ["about", "authorization"],
      ["absent", "-q", "authorization", "-q", "access", "-q", "permissions"],
    ]) {
      const result = run(dir, args, {
        FAKE_CCC_OTHER_INDEXING: "/tmp/fixture-a",
      });
      expect(result.code).toBe(0);
      expect(result.log).toContain("ccc search");
      expect(result.stderr).not.toContain("RESULT: BUSY");
    }
  });

  test("another project's index is named on timeout without becoming BUSY", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, ["about", "authorization", "--timeout-ms", "250"], {
      FAKE_CCC_OTHER_INDEXING: "/tmp/fixture-a",
      FAKE_CCC_SEARCH_SLEEP_SECONDS: "2",
    });
    expect(result.code).toBe(124);
    expect(result.stderr).toContain("search child timed out after 250ms");
    expect(result.stderr).toContain(
      'daemon-wide indexing observed before search: project="/tmp/fixture-a" state=indexing',
    );
    expect(result.stderr).toContain(
      'at timeout: project="/tmp/fixture-a" state=indexing',
    );
    expect(result.stderr).not.toContain("RESULT: BUSY");
  });

  test("an unavailable timeout status preserves the search timeout and prior observation", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, ["about", "authorization", "--timeout-ms", "250"], {
      FAKE_CCC_OTHER_INDEXING: "/tmp/fixture-a",
      FAKE_CCC_SEARCH_SLEEP_SECONDS: "2",
      FAKE_CCC_INDEXING_AFTER_SEARCH: "1",
      FAKE_CCC_STATUS_SLEEP_AFTER_SEARCH_SECONDS: "1",
    });
    expect(result.code).toBe(124);
    expect(result.stderr).toContain(
      'daemon-wide indexing observed before search: project="/tmp/fixture-a" state=indexing',
    );
    expect(result.stderr).toContain("at timeout: status unavailable");
    expect(result.stderr).not.toContain("RESULT: BUSY");
  });

  test("a target reindex alongside another project's index names the target in BUSY", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, ["about", "authorization", "--timeout-ms", "250"], {
      FAKE_CCC_OTHER_INDEXING: "/tmp/fixture-a",
      FAKE_CCC_INDEXING: "1",
      FAKE_CCC_SEARCH_SLEEP_SECONDS: "2",
    });
    expect(result.code).toBe(75);
    expect(result.stderr).toContain(
      `RESULT: BUSY route=concept; reindex running for project=${dir}`,
    );
    expect(result.stderr).toContain('project="/tmp/fixture-a" state=indexing');
  });

  test("an unreachable daemon remains FATAL and never becomes BUSY", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, ["about", "--query", "daemon unavailable"], {
      FAKE_CCC_DAEMON_DOWN: "1",
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "FATAL: could not read ccc daemon status before concept search",
    );
    expect(result.stderr).not.toContain("RESULT: BUSY");
    expect(result.log).not.toContain("ccc search");
  });

  test("concept in a jj workspace uses the backing repo index and identifies its scope", () => {
    const { dir: backing } = registerFreshGitProject();
    const workspace = jjWorkspace(backing);
    const result = run(
      workspace,
      ["about", "--query", "workspace backing index"],
      { FAKE_SEARCH_EXPECT_CWD: backing },
    );
    expect(result.code).toBe(0);
    expect(result.log).toContain("ccc daemon status");
    expect(result.log).toContain("ccc search workspace backing index");
    expect(result.stderr).toContain(`project=${backing}`);
    expect(result.stderr).toContain(`INDEX: backing repo ${backing}`);
    expect(result.stderr).toContain("workspace changes are not indexed");
    expect(result.stdout).toContain("RESULT: PASS route=concept engine=ccc");

    const absent = run(
      workspace,
      [
        "absent",
        "--query",
        "unindexed workspace edits",
        "--query",
        "workspace-only changes",
        "--query",
        "files absent from the backing index",
      ],
      { FAKE_SEARCH_EXPECT_CWD: backing },
    );
    expect(absent.code).toBe(0);
    expect(absent.log).toContain("ccc search unindexed workspace edits");
    expect(absent.stderr).toContain(`project=${backing}`);
    expect(absent.stderr).toContain(`INDEX: backing repo ${backing}`);
    expect(absent.stdout).toContain("RESULT: PASS route=battery engine=ccc");
  });

  test("an explicit --project naming a jj workspace resolves to the backing repo index", () => {
    const { dir: backing } = registerFreshGitProject();
    const workspace = jjWorkspace(backing);
    const result = run(
      workspace,
      ["about", "--query", "workspace backing index", "--project", "."],
      { FAKE_SEARCH_EXPECT_CWD: backing },
    );
    expect(result.stderr).not.toContain("unknown root");
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`INDEX: backing repo ${backing}`);
    expect(result.stdout).toContain("RESULT: PASS route=concept engine=ccc");
  });

  test("semantic results map backing repo paths into matching workspace files", () => {
    const { dir: backing } = registerFreshGitProject();
    const workspace = jjWorkspace(backing);
    mkdirSync(join(backing, "src"));
    mkdirSync(join(workspace, "src"));
    writeFileSync(join(backing, "src", "entry.ts"), "backing\n");
    writeFileSync(join(workspace, "src", "entry.ts"), "workspace\n");
    const result = run(
      workspace,
      ["about", "--query", "workspace path mapping"],
      {
        FAKE_SEARCH_EXPECT_CWD: backing,
        FAKE_CCC_RESULT_FILE: "src/entry.ts",
      },
    );

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(workspace, "src", "entry.ts"));
    expect(result.stdout).not.toContain(join(backing, "src", "entry.ts"));
  });

  test("semantic routes request reindex from the backing repo, never the jj workspace", () => {
    const { dir: backing } = registerGitProject();
    const workspace = jjWorkspace(backing);
    for (const [index, args] of [
      ["about", "--query", "unindexed backing"],
      ["exists", "--query", "unindexed backing"],
    ].entries()) {
      const result = run(workspace, args, { REPO_RETRIEVE_AUTO_INDEX: "1" });
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("NO_INDEX");
      expect(result.stderr).toContain(
        index === 0
          ? "reindex is running (pid"
          : "reindex not requested by this call",
      );
      expect(result.stderr).toContain(`project=${backing}`);
    }
  });

  test("index refuses a jj workspace", () => {
    const { dir: backing } = registerFreshGitProject();
    const workspace = jjWorkspace(backing);
    const result = run(workspace, ["index"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("index refused in jj workspace");
    expect(result.log).toBe("");
  });

  test("--project searches another registered corpus while --path stays inside it", () => {
    const caller = registerFreshGitProject().dir;
    const corpus = registerFreshGitProject().dir;
    mkdirSync(join(corpus, "knowledge"));
    const result = runFallback(
      caller,
      [
        "concept",
        "--project",
        corpus,
        "--path",
        "knowledge",
        "--query",
        "known reduction",
      ],
      { FAKE_SEARCH_EXPECT_CWD: corpus },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`project=${corpus}`);
    expect(result.log).toContain("--path knowledge/**");
    expect(result.log).not.toContain("--refresh");
  });

  test("--project also selects the cwd for lexical and structural routes", () => {
    const caller = registerProject();
    const corpus = registerFreshGitProject().dir;
    for (const route of ["literal", "exhaustive", "files", "structural"]) {
      const args = [route, "--project", corpus, "--path", "knowledge"];
      if (route !== "files") args.push("--query", "needle");
      const result = run(caller, args, { FAKE_SEARCH_EXPECT_CWD: corpus });
      expect(result.code).toBe(0);
      expect(result.stderr).toContain(`project=${corpus}`);
    }
  });

  test("semantic --project requires a registered root and refuses an unregistered corpus", () => {
    const caller = registerFreshGitProject().dir;
    const unregistered = tempDir("repo-retrieve-unregistered-");
    const result = run(caller, [
      "concept",
      "--project",
      unregistered,
      "--query",
      "known reduction",
    ]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      `unknown root ${unregistered}; registered roots that exist:`,
    );
    expect(result.log).toContain("ccc daemon status");
    expect(result.log).not.toContain("ccc search");
  });

  test("roots excludes missing registrations and explicit missing roots fail before search", () => {
    const caller = registerProject();
    const existing = registerProject();
    const missing = join(caller, "missing root");
    const projects = `  ${existing} [idle]\n  ${missing} [idle]`;
    const listing = run(caller, ["roots"], { FAKE_CCC_PROJECTS: projects });
    expect(listing.code).toBe(0);
    expect(listing.stdout.trim()).toBe(existing);
    expect(listing.stderr).toContain(
      `stale registration: ${missing} (missing)`,
    );
    for (const route of ["text", "about", "exists"]) {
      const result = run(
        caller,
        [route, "--project", missing, "--query", "needle"],
        { FAKE_CCC_PROJECTS: projects },
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        `unknown root ${missing}; registered roots that exist: ${existing}`,
      );
      expect(result.log.trim()).toBe("ccc daemon status");
    }
  });

  test("roots filters worktrees and catalogs and exposes all classifications as JSON", () => {
    const home = tempDir("rr-roots-home-");
    const primary = join(home, "project");
    const stale = join(home, "missing");
    const worktree = join(home, "project.ws", "ws_live");
    const staleWorktree = join(home, "project.ws", "ws_old");
    const cache = join(home, ".cache", "repo-retrieve", "catalog", "abc");
    for (const path of [primary, worktree, cache])
      mkdirSync(path, { recursive: true });
    const projects = [primary, stale, worktree, staleWorktree, cache]
      .map((path) => `  ${path} [idle]`)
      .join("\n");
    const env = { HOME: home, FAKE_CCC_PROJECTS: projects };
    const listing = run(primary, ["roots"], env);
    expect(listing.code).toBe(0);
    expect(listing.stdout.trim()).toBe(primary);
    expect(listing.stderr).toContain(`stale registration: ${stale} (missing)`);
    expect(listing.stderr).toContain("stale worktree registrations: 1");
    const all = run(primary, ["roots", "--all"], env);
    expect(all.stdout).toContain(worktree);
    expect(all.stdout).toContain(cache);
    expect(all.stderr).toContain(staleWorktree);
    const json = run(primary, ["roots", "--all", "--json"], env);
    const rootSchema = z.array(
      z.object({
        path: z.string(),
        kind: z.enum(["primary", "worktree", "cache"]),
        exists: z.boolean(),
      }),
    );
    expect(decodedJson(rootSchema, json.stdout)).toEqual([
      { path: primary, kind: "primary", exists: true },
      { path: worktree, kind: "worktree", exists: true },
      { path: cache, kind: "cache", exists: true },
      { path: stale, kind: "primary", exists: false },
      { path: staleWorktree, kind: "worktree", exists: false },
    ]);
    const filtered = run(primary, ["roots", "--json"], env);
    expect(decodedJson(rootSchema, filtered.stdout)).toEqual([
      { path: primary, kind: "primary", exists: true },
      { path: stale, kind: "primary", exists: false },
    ]);
    expect(filtered.stderr).toBe("");
  });

  test("automatic reindex targets the selected corpus, not the caller", async () => {
    const caller = registerFreshGitProject().dir;
    const { dir: corpus } = registerGitProject();
    plantIndexArtifact(corpus);
    writeWatermarkFile(corpus, { head: "a".repeat(40) });
    const result = run(
      caller,
      ["concept", "--project", corpus, "--query", "known reduction"],
      { FAKE_SEARCH_EXPECT_CWD: corpus, REPO_RETRIEVE_AUTO_INDEX: "1" },
    );

    expect(result.code).toBe(3);
    expect(result.stderr).toContain("reindex is running (pid");
    expect(result.stderr).toContain("NO_INDEX");
    expect(result.log).not.toContain("ccc search known reduction");
    const request = join(corpus, ".cocoindex_code", "INDEX_REQUEST.json");
    const readyBy = performance.now() + 10_000;
    while (!(await Bun.file(request).exists()) && performance.now() < readyBy)
      await Bun.sleep(25);
    expect(
      existsSync(join(corpus, ".cocoindex_code", "INDEX_REQUEST.json")),
    ).toBe(true);
    expect(
      existsSync(join(caller, ".cocoindex_code", "INDEX_REQUEST.json")),
    ).toBe(false);
  });

  test("a downstream head that closes stdout does not produce an EPIPE stack trace", () => {
    const tools = fakeTools();
    const result = spawnSync(
      "bash",
      [
        "-c",
        'set -o pipefail; "$1" "$2" files | head -3',
        "--",
        process.execPath,
        ROUTER,
      ],
      {
        cwd: registerProject(),
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          PATH: `${tools.bin}:${process.env["PATH"] ?? ""}`,
          FAKE_SEARCH_LOG: tools.log,
          FAKE_RG_THREE_LINES: "1",
          COCOINDEX_CODE_DB_PATH_MAPPING: "",
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("first\nsecond\nthird\n");
    expect(result.stderr).not.toContain("EPIPE");
    expect(result.stderr).not.toContain("at runRg");
  });

  test("a directory path is passed to ccc as a recursive file glob", () => {
    const { dir } = registerFreshGitProject();
    mkdirSync(join(dir, "knowledge"));

    const result = runFallback(
      dir,
      ["concept", "--query", "known content", "--path", "knowledge"],
      { FAKE_CCC_REQUIRE_RECURSIVE_DIRECTORY_PATH: "1" },
    );

    // The fixture models ccc's actual contract: --path is a file-path glob, so the
    // bare directory emitted by the pre-fix router produces no result blocks.
    expect(result.code).toBe(0);
    expect(result.log).toContain(
      "ccc search known content --limit 8 --path knowledge/**",
    );
    expect(result.stdout).toContain("RESULT: PASS route=concept engine=ccc");
  });

  test("a trailing slash on a directory path is normalized to the same recursive glob", () => {
    const { dir } = registerFreshGitProject();
    mkdirSync(join(dir, "knowledge"));

    const result = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "knowledge/",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("--path knowledge/**");
  });

  test("the project directory and an absolute in-project directory become recursive relative globs", () => {
    const { dir } = registerFreshGitProject();
    const knowledge = join(dir, "knowledge");
    mkdirSync(knowledge);

    // The project root is the glob `**`, which every indexed path matches: rr's own filter keeps
    // them all, so the KNN round answers and no full scan is needed.
    const root = run(
      dir,
      ["concept", "--query", "known content", "--path", "."],
      { FAKE_CCC_KNN_PATHS: "a.md,knowledge/b.md" },
    );
    const absolute = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      knowledge,
    ]);

    expect(root.code).toBe(0);
    expect(root.stdout).toContain("File: a.md:1-1");
    expect(root.stdout).toContain("File: knowledge/b.md:1-1");
    expect(root.log).not.toContain("--path");
    expect(absolute.code).toBe(0);
    expect(absolute.log).toContain("--path knowledge/**");
  });

  test("an in-project directory symlink is normalized, while an escaping symlink remains exact", () => {
    const { dir } = registerFreshGitProject();
    const knowledge = join(dir, "knowledge");
    const outsideDir = tempDir("repo-retrieve-outside-");
    mkdirSync(knowledge);
    symlinkSync(knowledge, join(dir, "knowledge-link"), "dir");
    symlinkSync(outsideDir, join(dir, "outside-link"), "dir");

    const inside = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "knowledge-link",
    ]);
    const outside = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "outside-link",
    ]);

    expect(inside.code).toBe(0);
    expect(inside.log).toContain("--path knowledge/**");
    expect(outside.code).toBe(0);
    expect(outside.log).toContain("--path outside-link");
    expect(outside.log).not.toContain("--path outside-link/**");
  });

  test("an existing directory with spaces remains one ccc argv element", () => {
    const { dir } = registerFreshGitProject();
    mkdirSync(join(dir, "knowledge space"));

    const result = runFallback(
      dir,
      ["concept", "--query", "known content", "--path", "knowledge space"],
      { FAKE_CCC_REQUIRE_SINGLE_SPACE_PATH: "1" },
    );

    expect(result.code).toBe(0);
    expect(result.log).toContain("--path knowledge space/**");
  });

  test("an explicit ccc path glob and an existing file path remain exact", () => {
    const { dir } = registerFreshGitProject();
    mkdirSync(join(dir, "knowledge"));
    writeFileSync(join(dir, "knowledge", "entry.md"), "fixture\n");

    const glob = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "knowledge/*.md",
    ]);
    const file = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "knowledge/entry.md",
    ]);

    expect(glob.code).toBe(0);
    expect(glob.log).toContain("--path knowledge/*.md");
    expect(file.code).toBe(0);
    expect(file.log).toContain("--path knowledge/entry.md");
  });

  test("existing paths containing ccc glob characters are matched literally", () => {
    const { dir } = registerFreshGitProject();
    mkdirSync(join(dir, "knowledge[exact]"));
    writeFileSync(join(dir, "knowledge*.md"), "fixture\n");

    // An existing directory or file whose name has GLOB metacharacters is a literal name.
    const directory = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "knowledge[exact]",
    ]);
    const file = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "knowledge*.md",
    ]);

    expect(directory.code).toBe(0);
    expect(directory.log).toContain("--path knowledge[[]exact]/**");
    expect(file.code).toBe(0);
    expect(file.log).toContain("--path knowledge[*].md");
  });

  test("a nonexistent or project-escaping path is not broadened into a recursive glob", () => {
    const { dir } = registerFreshGitProject();
    const outsideDir = tempDir("repo-retrieve-outside-");
    const outsidePath = relative(dir, outsideDir);

    const missing = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "missing",
    ]);
    const outside = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      outsidePath,
    ]);

    expect(missing.code).toBe(0);
    expect(missing.log).toContain("--path missing");
    expect(missing.log).not.toContain("--path missing/**");
    expect(outside.code).toBe(0);
    expect(outside.log).toContain(`--path ${outsidePath}`);
    expect(outside.log).not.toContain(`--path ${outsidePath}/**`);
  });

  test("the parent-directory path is not broadened into a recursive glob", () => {
    const { dir } = registerFreshGitProject();
    const result = runFallback(dir, [
      "concept",
      "--query",
      "known content",
      "--path",
      "..",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("--path ..");
    expect(result.log).not.toContain("--path ../**");
  });

  // The same normalised glob that reaches ccc on the full-scan fallback (tests above) is the one
  // rr's own filter applies to the path-less KNN rows. The fake returns this fixed corpus (fewer
  // rows than --limit, so the rounds finish without a fallback); each case names exactly the rows
  // SQLite GLOB selects for the glob cccSearchPath emits, and none of the decoys.
  describe("rr's own filter applies the normalised glob to the KNN rows", () => {
    const corpus = [
      "knowledge/a.md",
      "knowledge/b/c.md",
      "knowledgebase/x.md",
      "knowledge space/s.md",
      "knowledge[exact]/e.md",
      "knowledgee/decoy.md",
      "knowledge*.md",
      "knowledgeXY.md",
      "knowledge/entry.md",
      "src/a.ts",
      "outside-link/o.md",
      "missing/m.md",
    ];
    const cases: { name: string; path: string; expected: string[] }[] = [
      {
        name: "a directory",
        path: "knowledge",
        expected: ["knowledge/a.md", "knowledge/b/c.md", "knowledge/entry.md"],
      },
      {
        name: "a trailing slash",
        path: "knowledge/",
        expected: ["knowledge/a.md", "knowledge/b/c.md", "knowledge/entry.md"],
      },
      {
        name: "a directory with spaces",
        path: "knowledge space",
        expected: ["knowledge space/s.md"],
      },
      {
        name: "a directory whose name has glob characters is literal",
        path: "knowledge[exact]",
        expected: ["knowledge[exact]/e.md"],
      },
      {
        name: "a file whose name has glob characters is literal",
        path: "knowledge*.md",
        expected: ["knowledge*.md"],
      },
      {
        name: "an explicit glob is the caller's own pattern",
        path: "knowledge/*.md",
        expected: ["knowledge/a.md", "knowledge/b/c.md", "knowledge/entry.md"],
      },
      {
        name: "an existing file is exact",
        path: "knowledge/entry.md",
        expected: ["knowledge/entry.md"],
      },
      {
        name: "an in-project directory symlink selects its target",
        path: "knowledge-link",
        expected: ["knowledge/a.md", "knowledge/b/c.md", "knowledge/entry.md"],
      },
      {
        name: "an escaping symlink is not broadened",
        path: "outside-link",
        expected: [],
      },
      {
        name: "a nonexistent path is not broadened",
        path: "missing",
        expected: [],
      },
      {
        name: "the parent directory is not broadened",
        path: "..",
        expected: [],
      },
    ];
    for (const c of cases) {
      test(c.name, () => {
        const { dir } = registerFreshGitProject();
        mkdirSync(join(dir, "knowledge", "b"), { recursive: true });
        mkdirSync(join(dir, "knowledge space"));
        mkdirSync(join(dir, "knowledge[exact]"));
        writeFileSync(join(dir, "knowledge", "entry.md"), "fixture\n");
        writeFileSync(join(dir, "knowledge*.md"), "fixture\n");
        symlinkSync(join(dir, "knowledge"), join(dir, "knowledge-link"), "dir");
        symlinkSync(
          tempDir("repo-retrieve-outside-"),
          join(dir, "outside-link"),
          "dir",
        );

        const result = run(
          dir,
          ["concept", "--query", "known content", "--path", c.path],
          { FAKE_CCC_KNN_PATHS: corpus.join(",") },
        );

        const files = [...result.stdout.matchAll(/^File: (.+):1-1 \[/gmu)].map(
          (m) => m[1],
        );
        expect(files).toEqual(c.expected);
        // Every call was the path-less KNN; no --path reached ccc, nothing was broadened.
        expect(result.log).not.toContain("--path");
        expect(result.log).toContain("--json");
        expect(result.code).toBe(c.expected.length === 0 ? 1 : 0);
        if (c.expected.length === 0)
          expect(result.stderr).toContain("RESULT: NO_MATCH route=concept");
      });
    }
  });

  test("battery applies the same recursive directory glob to every query", () => {
    const { dir } = registerFreshGitProject();
    mkdirSync(join(dir, "knowledge"));

    const result = run(dir, [
      "battery",
      "--query",
      "first",
      "--query",
      "second",
      "--query",
      "third",
      "--path",
      "knowledge",
    ]);
    const searches = result.log
      .trim()
      .split("\n")
      .filter((call) => call.startsWith("ccc search"));

    expect(result.code).toBe(0);
    expect(searches).toHaveLength(3);
    for (const search of searches) {
      expect(search).toContain("--path knowledge/**");
    }
  });

  test("an exit-zero empty ccc result is not reported as PASS", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, ["concept", "--query", "known positive control"], {
      FAKE_SEARCH_EMPTY: "1",
      FAKE_SEARCH_NOISE: "1",
    });

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).toContain("RESULT: NO_MATCH");
  });

  test("battery requires at least three queries", () => {
    const result = run(registerProject(), [
      "battery",
      "--query",
      "first",
      "--query",
      "second",
    ]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("at least 3");
    expect(result.log).toBe("");
  });

  test("battery runs every query without an implicit refresh", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, [
      "battery",
      "--query",
      "first mechanism",
      "--query",
      "second vocabulary",
      "--query",
      "third Japanese query",
    ]);
    const calls = result.log
      .trim()
      .split("\n")
      .filter((call) => call.startsWith("ccc search"));

    expect(result.code).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[0]).not.toContain("--refresh");
    expect(calls[1]).not.toContain("--refresh");
    expect(calls[2]).not.toContain("--refresh");
    expect(result.stdout).toContain("queries=3");
  });

  test("semantic refresh is refused before it can bypass index admission", () => {
    const { dir } = registerFreshGitProject();
    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
      "--refresh",
    ]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--refresh cannot bypass admission");
    expect(result.stderr).toContain("rr index --plan");
    expect(result.log).not.toContain("ccc search");
  });

  test("a completed current index still serves while ccc refresh work is indexing", () => {
    const { dir } = registerFreshGitProject();
    const result = run(
      dir,
      // 2000, not 30: on macOS spawning the fake ccc alone can exceed 30 ms, which read as exit 124
      // (timeout) instead of the 75 under test. 75 vs 124 is the assertion, not the bound.
      ["concept", "--query", "semantic request", "--timeout-ms", "2000"],
      { FAKE_CCC_INDEXING: "1" },
    );

    expect(result.code).toBe(0);
    expect(result.log).toContain("ccc daemon status");
    expect(result.log).toContain("ccc search semantic request");
    expect(result.stdout).toContain("RESULT: PASS route=concept");
    expect(result.stderr).toContain("INDEX: reindex running");
  });

  test("a stale index is refused while its detached reindex runs", () => {
    const { dir } = registerGitProject();
    run(dir, ["index"]);
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);

    const result = run(dir, ["concept", "--query", "semantic request"], {
      FAKE_CCC_INDEXING: "1",
      REPO_RETRIEVE_MAX_STALE_COMMITS: "2000",
      REPO_RETRIEVE_MAX_STALE_AGE_MS: "999999999999",
    });
    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).toContain("gap=1 commits");
    expect(result.stderr).toContain("reindex is running");
    expect(result.log).not.toContain("ccc search semantic request");
  });

  test("a fresh watermark matching current HEAD lets concept search proceed", () => {
    const { dir, head } = registerGitProject();
    plantIndexArtifact(dir);
    writeWatermarkFile(dir, { head });

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("ccc search where authorization is enforced");
    expect(result.stdout).toContain("RESULT: PASS route=concept engine=ccc");
  });

  test("a watermark built at a different HEAD is refused as NO_INDEX, naming both HEADs and the remedy", () => {
    const { dir, head } = registerGitProject();
    const staleHead = "a".repeat(40);
    writeWatermarkFile(dir, { head: staleHead });

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
    expect(result.stderr).toContain(`index was built at HEAD=${staleHead}`);
    expect(result.stderr).toContain(`working tree is now at HEAD=${head}`);
    expect(result.stderr).toContain("Remedy: run 'repo-retrieve index'");
    // The gate only probes daemon status; no semantic search is sent to ccc.
    expect(result.log).not.toContain("ccc search");
  });

  for (const [route, resultRoute, args] of [
    ["about", "concept", ["--query", "where authorization is enforced"]],
    [
      "absent",
      "battery",
      ["--query", "first", "--query", "second", "--query", "third"],
    ],
    ["exists", "exists", ["--query", "add without wrapping"]],
  ] as const) {
    test(`${route} reports NO_INDEX as UNVERIFIED JSON and gives recovery guidance`, () => {
      const { dir } = registerGitProject();
      const result = run(dir, [route, ...args, "--json"]);

      expect(result.code).toBe(3);
      expect(result.stderr).toContain(`RESULT: NO_INDEX route=${resultRoute}`);
      expect(result.stderr).toContain("Cause: no current certified ccc index");
      expect(result.stderr).toContain(
        "check progress with 'rr index --status'",
      );
      expect(result.stderr).not.toContain(
        "Repair: from this project root run 'rr index --init'",
      );
      expect(result.stderr).toContain("rr text");
      expect(result.stderr).toContain("rr regex");
      expect(result.stderr).toContain("rr files");
      expect(result.stdout).not.toContain("PASS");
      expect(
        decodedJson(
          z.object({
            status: z.string(),
            verdict: z.string(),
            route: z.string(),
            project: z.string(),
          }),
          result.stdout,
        ),
      ).toMatchObject({
        status: "NO_INDEX",
        verdict: "UNVERIFIED",
        route: resultRoute,
        project: dir,
      });
      expect(result.log).not.toContain("ccc search");
    });
  }

  test("NO_INDEX identifies an unavailable ccc daemon", () => {
    const { dir } = registerGitProject();
    const result = run(
      dir,
      ["about", "--query", "where authorization is enforced", "--json"],
      { FAKE_CCC_DAEMON_DOWN: "1" },
    );

    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      "ccc daemon status failed (exit 1); the daemon is unavailable",
    );
    expect(
      decodedJson(z.object({ verdict: z.string() }), result.stdout),
    ).toMatchObject({ verdict: "UNVERIFIED" });
  });

  test("a head-drift NO_INDEX names the watermark's indexedAt, so a PI can cite it (row 7)", () => {
    const { dir } = registerGitProject();
    const staleHead = "a".repeat(40);
    const builtAt = "2026-08-30T12:00:00.000Z";
    writeWatermarkFile(dir, { head: staleHead, indexedAt: builtAt });

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain(`indexedAt=${builtAt}`);
  });

  test("battery is refused as NO_INDEX before any query runs, not partway through", () => {
    const { dir } = registerGitProject();
    writeWatermarkFile(dir, { head: "b".repeat(40) });

    const result = run(dir, [
      "battery",
      "--query",
      "first",
      "--query",
      "second",
      "--query",
      "third",
    ]);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=battery engine=ccc",
    );
    expect(result.log).not.toContain("ccc search");
  });

  test("a missing watermark file is treated as stale, never as fresh", () => {
    const { dir, head } = registerGitProject();
    // No watermark written at all — this is the state of EVERY ccc project on the machine
    // before this gate existed; treating it as fresh would make the gate a no-op on day one.

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
    expect(result.stderr).toContain("no freshness watermark at");
    expect(result.stderr).toContain(`current HEAD=${head}`);
    expect(result.log).not.toContain("ccc search");
  });

  test("a corrupt watermark file is treated as stale, never as fresh", () => {
    const { dir } = registerGitProject();
    writeFileSync(watermarkFilePath(dir), "not valid json{{{");

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
    expect(result.stderr).toContain("unreadable/corrupt");
    expect(result.log).not.toContain("ccc search");
  });

  // --- Item 1 regressions: a project with no git HEAD is a RECORDABLE fact that only `index` may
  // write, never a fact the read side infers from silence. ---------------------------------------

  test("a never-indexed project with no git HEAD at all is refused as NO_INDEX, not warned-and-proceed", () => {
    // registerProject() alone (no git init) models a ccc-registered directory that either isn't
    // a git repo or has no commits yet — a real, if rare, state. BEFORE THE FIX this fell through
    // a warn-and-proceed branch straight to a served `RESULT: PASS` on stdout with exit 0 --
    // byte-for-byte indistinguishable, to a caller reading only stdout+exit code, from a
    // genuinely verified answer. Reproduced live: a non-git ccc project was indexed once, its
    // indexed file was then rewritten without reindexing, and the stale content still came back
    // as PASS. AFTER THE FIX it gets exactly the same refusal any other unindexed project gets.
    const dir = registerProject();

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).not.toContain("WARNING:");
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
    expect(result.stderr).toContain("current HEAD=(none");
    expect(result.log).not.toContain("ccc search");
  });

  // (Coverage for "indexing a no-git project records a verified head:null watermark, and search
  // then passes" lives below, under "index records a verified head:null watermark for a project
  // with no git HEAD" -- it exercises the same null-HEAD path through the surviving `index`
  // command, so it is not duplicated here.)

  test("a no-git watermark stops matching the instant the project gains a git HEAD", () => {
    const dir = registerProject();
    run(dir, ["index"]); // records head: null

    gitCmd(dir, ["init", "-q"]);
    gitCmd(dir, ["config", "user.email", "repo-retrieve-test@example.com"]);
    gitCmd(dir, ["config", "user.name", "repo-retrieve-test"]);
    gitCmd(dir, ["add", "-A"]);
    gitCmd(dir, [
      "commit",
      "-q",
      "-m",
      "gained a HEAD after being indexed as headless",
    ]);

    const result = run(dir, ["concept", "--query", "x"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
  });

  test("a stale watermark does not block the literal rg route", () => {
    const { dir } = registerGitProject();
    writeWatermarkFile(dir, { head: "c".repeat(40) });

    const result = run(dir, ["literal", "--query", "TODO"]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("rg --fixed-strings");
    expect(result.stdout).toContain("RESULT: PASS route=literal engine=rg");
  });

  // --- `stamp` deletion regressions: the subcommand asserted freshness without ever running an
  // indexer, and was defeated live by `GIT_COMMITTER_DATE`/`git commit --date=` — one standard
  // git flag backdated a commit, `stamp` certified the (now stale) index as fresh at that commit,
  // and the stale content came back as RESULT: PASS exit 0 with no race required. It was deleted
  // rather than patched again; a leftover watermark it already wrote must still be refused. ------

  test('a leftover source:"stamp" watermark is refused, never silently trusted', () => {
    const { dir, head } = registerGitProject();
    plantIndexArtifact(dir);
    writeWatermarkFile(dir, { head, source: "stamp" }); // as the deleted subcommand used to write

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
    expect(result.stderr).toContain('source="stamp"');
    expect(result.stderr).toContain("Remedy: run 'repo-retrieve index'");
    // The gate refuses BEFORE the child ever runs — no ccc invocation reaches the log.
    expect(result.log).not.toContain("ccc search");
  });

  test("a watermark matching current HEAD with no ccc index artifacts on disk is refused, not served as PASS", () => {
    // The read side used to trust head-equality alone. A hand-written watermark in a directory
    // `ccc index` never touched — the exact defect a verifier reproduced — must not pass either.
    const { dir, head } = registerGitProject();
    writeWatermarkFile(dir, { head }); // no plantIndexArtifact(dir): .cocoindex_code has only settings.yml

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "RESULT: NO_INDEX route=concept engine=ccc",
    );
    expect(result.stderr).toContain("no ccc index artifacts exist");
    expect(result.stderr).toContain("Remedy: run 'repo-retrieve index'");
    expect(result.log).not.toContain("ccc search");
  });

  test("an index-sourced watermark backed by a real index artifact is served at full confidence", () => {
    const { dir, head } = registerGitProject();
    plantIndexArtifact(dir);
    writeWatermarkFile(dir, { head }); // helper defaults source: "index"

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("confidence=verified(index)");
    expect(result.stdout).not.toContain("operator-asserted");
  });

  test("a fresh result carries the watermark's indexedAt and head, not only a bare confidence tag (2026-09-04)", () => {
    const { dir, head } = registerGitProject();
    plantIndexArtifact(dir);
    const builtAt = "2026-09-01T00:00:00.000Z";
    writeWatermarkFile(dir, { head, indexedAt: builtAt });

    const result = run(dir, [
      "concept",
      "--query",
      "where authorization is enforced",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`indexedAt=${builtAt}`);
    expect(result.stdout).toContain(`head=${head}`);
  });

  test("a rejected admission plan never invokes the ccc CLI index command", () => {
    const dir = registerProject();
    writeFileSync(
      join(dir, ".cocoindex_code", "rr.toml"),
      "[index]\nmax_est_chunks = 1\n",
    );
    const planFile = join(
      tmpdir(),
      `repo-retrieve-refused-${crypto.randomUUID()}.jsonl`,
    );
    writeFileSync(
      planFile,
      `${JSON.stringify({ path: "payload.json", bytes: 4096, est_chunks: 2, kind: "text" })}\n`,
    );

    const result = run(dir, ["index"], { FAKE_PLAN_FILE: planFile });

    expect(result.code).toBe(4);
    expect(result.stderr).toContain("est_chunks 2 > 1");
    expect(result.log).not.toContain("ccc index");
    expect(result.log).toBe("");
  });

  test("index runs ccc index then records the watermark at the resulting HEAD, labelled verified", () => {
    const { dir, head } = registerGitProject();

    const result = run(dir, ["index"]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("ccc index");
    expect(result.stdout).toContain(
      `RESULT: INDEXED project=${dir} head=${head}`,
    );
    expect(result.stdout).toContain("confidence=verified(index)");
    const written = readWrittenWatermark(dir);
    expect(written.head).toBe(head);
    expect(written.source).toBe("index");

    const search = run(dir, ["concept", "--query", "x"]);
    expect(search.code).toBe(0);
    expect(search.stdout).toContain("confidence=verified(index)");
  });

  test("request reconciliation retires an unresolved prior token only after verified foreground success", () => {
    const { dir, head } = registerFreshGitProject();
    const path = join(dir, ".cocoindex_code", "INDEX_REQUEST.json");
    const request = {
      head: "a".repeat(40),
      requestedAt: "old",
      state: "pending",
    };
    writeFileSync(path, JSON.stringify(request));
    const before = run(dir, ["index", "--status"]);
    expect(before.stdout).toContain("state=stale");
    expect(before.stdout).toContain(`built=${head} gap=0`);
    expect(before.stdout).toContain("reindex=not-running");
    expect(run(dir, ["index"], { FAKE_CCC_CHUNK_DELTA: "1" }).code).toBe(0);
    const status = run(dir, ["index", "--status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("state=complete");
    expect(status.stdout).toContain(`built=${head} gap=0 reindex=not-running`);
    const recorded = decodedJson(
      z.object({
        head: z.string(),
        completedHead: z.string().optional(),
        id: z.string().optional(),
        requestedAt: z.string(),
        state: z.string(),
      }),
      readFileSync(path, "utf8"),
    );
    expect(recorded.head).toBe(request.head);
    expect(recorded.completedHead).toBe(head);
    expect(status.stdout).toContain(
      `requested=${request.head} completed=${head}`,
    );
  });

  test("index status distinguishes the current head from a stale requested head", () => {
    const { dir, head } = registerGitProject();
    const requested = "a".repeat(40);
    expect(requested).not.toBe(head);
    writeFileSync(
      join(dir, ".cocoindex_code", "INDEX_REQUEST.json"),
      JSON.stringify({ head: requested, requestedAt: "old", state: "pending" }),
    );

    const status = run(dir, ["index", "--status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(` current=${head} requested=${requested}`);
    expect(status.stdout).not.toContain(" head=");
    expect(status.stdout.match(/ requested=/gu)).toHaveLength(1);
  });

  test("request reconciliation completes legacy current-head requests and leaves request-free indexes idle", () => {
    const { dir, head } = registerGitProject();
    expect(run(dir, ["index"]).code).toBe(0);
    const idle = run(dir, ["index", "--status"]);
    expect(idle.stdout).toBe(
      `RESULT: INDEX_STATUS project=${dir} state=idle daemon=idle built=${head} gap=0 reindex=not-running current=${head} remote-relation=unknown\n`,
    );
    const path = join(dir, ".cocoindex_code", "INDEX_REQUEST.json");
    writeFileSync(
      path,
      JSON.stringify({ head, requestedAt: "old", state: "complete" }),
    );
    expect(run(dir, ["index", "--status"]).stdout).toContain("state=complete");
    writeFileSync(
      path,
      JSON.stringify({ head, requestedAt: "old", state: "pending" }),
    );
    expect(run(dir, ["index"]).code).toBe(0);
    expect(run(dir, ["index", "--status"]).stdout).toContain("state=complete");
  });

  test("status compares HEAD with the recorded origin alpha without fetching", () => {
    const { dir, head } = registerFreshGitProject();
    const status = (relation: string) => {
      const result = run(dir, ["index", "--status"]);
      expect(result.code).toBe(0);
      const current = gitCmd(dir, ["rev-parse", "HEAD"]).trim();
      expect(result.stdout).toBe(
        `RESULT: INDEX_STATUS project=${dir} state=idle daemon=idle built=${current} gap=0 reindex=not-running current=${current} remote-relation=${relation}\n`,
      );
    };
    status("unknown");
    gitCmd(dir, ["update-ref", "refs/remotes/origin/alpha", head]);
    status("equal");
    gitCmd(dir, ["commit", "--allow-empty", "-q", "-m", "one"]);
    gitCmd(dir, ["commit", "--allow-empty", "-q", "-m", "two"]);
    const advanced = gitCmd(dir, ["rev-parse", "HEAD"]).trim();
    writeWatermarkFile(dir, { head: advanced });
    status("ahead 2");
    gitCmd(dir, ["update-ref", "refs/remotes/origin/alpha", advanced]);
    gitCmd(dir, ["reset", "--hard", head]);
    writeWatermarkFile(dir, { head });
    status("behind 2");
    gitCmd(dir, ["commit", "--allow-empty", "-q", "-m", "other"]);
    writeWatermarkFile(dir, {
      head: gitCmd(dir, ["rev-parse", "HEAD"]).trim(),
    });
    status("diverged");
  });

  test("request reconciliation preserves a newer same-head request created during foreground or worker indexing", () => {
    for (const worker of [false, true]) {
      const { dir, head } = registerGitProject();
      const path = join(dir, ".cocoindex_code", "INDEX_REQUEST.json");
      writeFileSync(
        path,
        JSON.stringify({
          id: "old",
          head,
          requestedAt: "old",
          state: "pending",
        }),
      );
      const replacement = {
        id: "new",
        head,
        requestedAt: "new",
        state: "pending",
      };
      const fixture = join(dir, "replacement.json");
      writeFileSync(fixture, JSON.stringify(replacement));
      const result = run(dir, ["index"], {
        FAKE_CCC_REPLACE_REQUEST: fixture,
        REPO_RETRIEVE_INDEX_WORKER: worker ? "1" : "0",
        REPO_RETRIEVE_INDEX_REQUEST_HEAD: head,
        REPO_RETRIEVE_INDEX_REQUEST_ID: "old",
      });
      expect(result.code).toBe(0);
      expect(
        decodedJson(
          z.object({
            head: z.string(),
            completedHead: z.string().optional(),
            id: z.string().optional(),
            requestedAt: z.string(),
            state: z.string(),
          }),
          readFileSync(path, "utf8"),
        ),
      ).toEqual(replacement);
      const status = run(dir, ["index", "--status"]);
      expect(status.stdout).toContain("state=pending");
      expect(status.stdout).toContain("gap=0 reindex=not-running");
    }
  });

  test("request reconciliation leaves failed, unverified and HEAD-drift scans unresolved", () => {
    for (const env of [
      { FAKE_SEARCH_EXIT: "7" },
      { FAKE_CCC_NO_ARTIFACT: "1" },
      { FAKE_CCC_MUTATE_GIT_DURING_INDEX: "1" },
    ]) {
      const { dir, head } = registerGitProject();
      const path = join(dir, ".cocoindex_code", "INDEX_REQUEST.json");
      const request = { head, requestedAt: "old", state: "pending" };
      writeFileSync(path, JSON.stringify(request));
      const result = run(dir, ["index"], env);
      if (env.FAKE_CCC_MUTATE_GIT_DURING_INDEX !== "1")
        expect(result.code).not.toBe(0);
      expect(
        decodedJson(
          z.object({
            head: z.string(),
            completedHead: z.string().optional(),
            id: z.string().optional(),
            requestedAt: z.string(),
            state: z.string(),
          }),
          readFileSync(path, "utf8"),
        ),
      ).toEqual(request);
      const status = run(dir, ["index", "--status"]);
      expect(status.stdout).not.toContain("state=complete");
      expect(status.stdout).toContain("reindex=not-running");
    }
  });

  test("request reconciliation status reports invalid input, live workers and daemon indexing truthfully", () => {
    const { dir, head } = registerFreshGitProject();
    const path = join(dir, ".cocoindex_code", "INDEX_REQUEST.json");
    writeFileSync(path, "invalid JSON");
    const invalid = run(dir, ["index", "--status"]);
    expect(invalid.stdout).toContain("state=invalid");
    expect(invalid.stdout).toContain("remedy=run-repo-retrieve-index");
    expect(invalid.stdout).toContain("reindex=not-running");
    expect(readFileSync(path, "utf8")).toBe("invalid JSON");
    writeFileSync(
      path,
      JSON.stringify({
        head,
        requestedAt: "old",
        state: "pending",
        pid: process.pid,
      }),
    );
    expect(run(dir, ["index", "--status"]).stdout).toContain("reindex=running");
    writeFileSync(
      path,
      JSON.stringify({
        head: "b".repeat(40),
        requestedAt: "old",
        state: "pending",
      }),
    );
    expect(
      run(dir, ["index", "--status"], { FAKE_CCC_INDEXING: "1" }).stdout,
    ).toContain("reindex=running");
    expect(
      run(dir, ["index", "--status"], { FAKE_CCC_DAEMON_DOWN: "1" }).stdout,
    ).toContain("reindex=unknown");
  });

  test("detached index records its watermark after the background worker finishes", () => {
    const { dir, head } = registerGitProject();
    const requested = run(dir, ["index", "--detach"]);
    expect(requested.code).toBe(0);
    expect(requested.stdout).toContain("RESULT: INDEX_REQUESTED");

    let status = run(dir, ["index", "--status"]);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (status.stdout.includes("worker_exit=0")) break;
      status = run(dir, ["index", "--status"]);
      Bun.sleepSync(50);
    }
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("state=complete");
    expect(status.stdout).toContain(
      `requested=${head} completed=${head} worker_exit=0`,
    );
    expect(readWrittenWatermark(dir).head).toBe(head);
  });

  test("detached worker records a failing backend exit and stderr tail", () => {
    const { dir, head } = registerGitProject();
    const requested = run(dir, ["index", "--detach"], {
      FAKE_SEARCH_EXIT: "7",
      FAKE_CCC_STDERR: "backend failure marker",
    });
    expect(requested.code).toBe(0);
    let status = run(dir, ["index", "--status"]);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (status.stdout.includes("worker_exit=")) break;
      Bun.sleepSync(50);
      status = run(dir, ["index", "--status"]);
    }
    expect(status.stdout).toContain("state=failed");
    expect(status.stdout).toContain(`requested=${head} worker_exit=7`);
    expect(status.stdout).toContain("backend failure marker");
    const request = decodedJson(
      z.object({
        state: z.string(),
        exitCode: z.number(),
        stderrTail: z.string(),
      }),
      readFileSync(join(dir, ".cocoindex_code", "INDEX_REQUEST.json"), "utf8"),
    );
    expect(request.state).toBe("failed");
    expect(request.exitCode).toBe(7);
    expect(request.stderrTail).toContain("backend failure marker");
  });

  test("a killed detached worker is recorded as failed", () => {
    const { dir } = registerGitProject();
    expect(
      run(dir, ["index", "--detach"], { FAKE_CCC_KILL_WORKER: "1" }).code,
    ).toBe(0);
    let status = run(dir, ["index", "--status"]);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (status.stdout.includes("worker_exit=")) break;
      Bun.sleepSync(50);
      status = run(dir, ["index", "--status"]);
    }
    expect(status.stdout).toContain("state=failed");
    expect(status.stdout).toContain("worker_exit=137");
  });

  test("detached index reports stale and leaves the watermark unwritten when HEAD moves", () => {
    const { dir, head } = registerGitProject();
    const requested = run(dir, ["index", "--detach"], {
      FAKE_CCC_INDEX_SLEEP: "1",
    });
    expect(requested.code).toBe(0);
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);
    const movedHead = gitCmd(dir, ["rev-parse", "HEAD"]).trim();
    expect(movedHead).not.toBe(head);

    const status = run(dir, ["index", "--status"]);
    expect(status.stdout).toContain("state=stale");
    Bun.sleepSync(2_200);
    expect(existsSync(watermarkFilePath(dir))).toBe(false);
  });

  test("a plain 'ccc index' run by hand does not permanently stick the watermark stale — the wrapper both reindexes and records the watermark in one step", () => {
    const { dir, head: firstHead } = registerGitProject();
    run(dir, ["index"]);
    // A real change: with this fake ccc the scope cannot be decided, so any path counts.
    writeFileSync(join(dir, "second.md"), "second\n");
    gitCmd(dir, ["add", "second.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "second"]);
    const secondHead = gitCmd(dir, ["rev-parse", "HEAD"]).trim();
    expect(secondHead).not.toBe(firstHead);

    // Before re-indexing, the watermark from the first commit is now stale for the new HEAD.
    const stale = run(dir, ["concept", "--query", "x"]);
    expect(stale.code).toBe(3);
    expect(stale.stderr).toContain("gap=1");

    // repo-retrieve index closes the gap in one step: reindex + record the watermark at the
    // CURRENT head.
    const result = run(dir, ["index"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      `RESULT: INDEXED project=${dir} head=${secondHead}`,
    );

    const fresh = run(dir, ["concept", "--query", "x"]);
    expect(fresh.code).toBe(0);
  });

  test("fresh and out-of-scope indexes serve search and shape routes", () => {
    const routes = [
      ["about", "x"],
      ["absent", "-q", "x", "-q", "y", "-q", "z"],
      ["shape", "x"],
    ];
    const { dir } = registerFreshGitProject();
    for (const route of routes) {
      const fresh = run(dir, route);
      expect(fresh.code).toBe(0);
      expect(fresh.stdout).toContain("status=fresh");
    }
    writeFileSync(join(dir, "excluded.txt"), "excluded\n");
    gitCmd(dir, ["add", "excluded.txt"]);
    gitCmd(dir, ["commit", "-q", "-m", "excluded"]);
    for (const route of routes) {
      const fresh = run(dir, route, { FAKE_SCOPE_RESULT: "[]" });
      expect(fresh.code).toBe(0);
      expect(fresh.stdout).toContain("status=fresh");
    }
  });

  test("all semantic routes refuse in-scope drift with gap and reindex state", () => {
    const routes = [
      ["about", "x"],
      ["absent", "-q", "x", "-q", "y", "-q", "z"],
      ["shape", "x"],
      ["exists", "x"],
      ["definition", "x"],
    ];
    const { dir } = registerFreshGitProject();
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);
    gitCmd(dir, ["commit", "--allow-empty", "-q", "-m", "next"]);
    writeFileSync(
      join(dir, ".cocoindex_code", "AUTO_REINDEX_AT"),
      `${Temporal.Now.instant().epochMilliseconds}\n`,
    );
    for (const route of routes) {
      const result = run(dir, route, {
        FAKE_SCOPE_RESULT: '["later.md"]',
        REPO_RETRIEVE_LAG_SERVE_COMMITS: "0",
      });
      expect(result.code, `${route.join(" ")}: ${result.stderr}`).toBe(3);
      expect(result.stderr).toContain("RESULT: NO_INDEX");
      expect(result.stderr).toContain("gap=2 commits");
      expect(result.stderr).toContain("reindex");
      expect(result.stdout).not.toContain("RESULT: PASS");
      expect(result.log).not.toContain("ccc search");
      expect(result.log).not.toContain("ccc grep");
    }
  });

  // cc493260a: an index a few commits behind HEAD answers at once, naming the lag and the changed
  // paths, and requests the reindex in the background. Past REPO_RETRIEVE_LAG_SERVE_COMMITS the
  // stale index is caught up or refused, as the tests around this one pin with a limit of 0.
  test("an index within the lag limit answers now, naming the lag and the changed paths", () => {
    const { dir } = registerFreshGitProject();
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);
    const result = run(dir, ["about", "x"], {
      FAKE_SCOPE_RESULT: '["later.md"]',
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toContain("INDEX: lagging 1 commit");
    expect(result.stdout + result.stderr).toContain("later.md");
    expect(result.log).toContain("ccc search");
  });

  test("a stale request reports a newly requested reindex", () => {
    const { dir } = registerFreshGitProject();
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);
    const result = run(dir, ["about", "x"], {
      FAKE_SCOPE_RESULT: '["later.md"]',
      REPO_RETRIEVE_LAG_SERVE_COMMITS: "0",
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("gap=1 commits");
    expect(result.stderr).toContain("reindex is running (pid");
  });

  test("a stale index is caught up: the search waits for the reindex and answers fresh", () => {
    const { dir } = registerFreshGitProject();
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);
    const result = run(
      dir,
      ["about", "x"],
      {
        FAKE_SCOPE_RESULT: '["later.md"]',
        REPO_RETRIEVE_CATCH_UP_MS: "20000",
        REPO_RETRIEVE_LAG_SERVE_COMMITS: "0",
      },
      30_000,
    );
    expect(result.stderr).toContain("waiting up to 20 s for the reindex");
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain("status=fresh");
  });

  // 2026-11-25 (research-record-v3): a call that waited past 9 s for the reindex then gave the
  // daemon status read the remainder of a 9 s process-uptime budget -- 1 ms -- and died FATAL.
  // The search budget counts the call's own work, not the time it spent waiting.
  test("a catch-up that waits longer than the search budget still searches", () => {
    const { dir } = registerFreshGitProject();
    writeFileSync(join(dir, "later.md"), "later\n");
    gitCmd(dir, ["add", "later.md"]);
    gitCmd(dir, ["commit", "-q", "-m", "later"]);
    const result = run(
      dir,
      ["about", "x"],
      {
        FAKE_SCOPE_RESULT: '["later.md"]',
        FAKE_CCC_INDEX_SECONDS: "11",
        REPO_RETRIEVE_CATCH_UP_MS: "40000",
        REPO_RETRIEVE_LAG_SERVE_COMMITS: "0",
      },
      60_000,
    );
    expect(result.stderr).not.toContain("timed out after 1ms");
    expect(result.stderr).not.toContain("could not read ccc daemon status");
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain("status=fresh");
  }, 70_000);

  test("a HEAD drift that changes no path is not staleness: served, with a NOTE", () => {
    const { dir } = registerGitProject();
    run(dir, ["index"]);
    gitCmd(dir, ["commit", "--allow-empty", "-q", "-m", "empty"]);

    const result = run(dir, ["concept", "--query", "x"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("all 0 path(s) changed since are outside");
    expect(result.stdout).toContain("status=fresh");
  });

  test("out-of-scope changed files still produce a fresh result", () => {
    const { dir } = registerGitProject();
    run(dir, ["index"]);
    writeFileSync(join(dir, "excluded.txt"), "excluded\n");
    gitCmd(dir, ["add", "excluded.txt"]);
    gitCmd(dir, ["commit", "-q", "-m", "excluded"]);
    const result = run(dir, ["about", "x"], { FAKE_SCOPE_RESULT: "[]" });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("all 1 path(s) changed since are outside");
    expect(result.stdout).toContain("status=fresh");
  });

  test("index leaves the watermark unchanged when ccc index itself fails", () => {
    const { dir } = registerGitProject();
    run(dir, ["index"]); // establish a known-good watermark first
    const before = readFileSync(watermarkFilePath(dir), "utf8");

    const result = run(dir, ["index"], { FAKE_SEARCH_EXIT: "1" });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("FATAL: ccc index failed");
    expect(readFileSync(watermarkFilePath(dir), "utf8")).toBe(before);
  });

  test.each([124, 125])(
    "native ccc exit %i carries its stderr in the final FATAL and is not called a budget abort",
    async (exitCode) => {
      const { dir } = registerGitProject();
      run(dir, ["index"]);
      const before = await Bun.file(watermarkFilePath(dir)).text();
      const result = run(dir, ["index"], {
        FAKE_SEARCH_EXIT: String(exitCode),
        FAKE_CCC_STDERR:
          "discarded-prefix" +
          "x".repeat(40_000) +
          "\nfixture ccc: database is locked",
      });
      expect(result.code).toBe(exitCode);
      const fatal = result.stderr.trim().split("\n").at(-1) ?? "";
      expect(fatal).toContain(`ccc exited ${exitCode}`);
      expect(fatal).toContain("fixture ccc: database is locked");
      expect(fatal).not.toContain("discarded-prefix");
      expect(fatal.length).toBeLessThan(17_000);
      expect(result.stderr).not.toContain("measured ETA exceeds");
      expect(await Bun.file(watermarkFilePath(dir)).text()).toBe(before);
    },
  );

  test("a small net chunk increase during a large incremental index does not trigger projected ETA cancellation", async () => {
    const dir = registerProject();
    // This fixture exercises incremental progress after admission. Its synthetic
    // 8 MB source needs the same exact-file allowance as a real oversized source.
    writeFileSync(join(dir, "source.ts"), "fixture source\n");
    writeFileSync(
      join(dir, ".cocoindex_code", "rr.toml"),
      '[index.file_byte_allowances]\n"source.ts" = 8000000\n',
    );
    const planFile = join(dir, "plan.jsonl");
    await Bun.write(
      planFile,
      JSON.stringify({
        path: "source.ts",
        bytes: 8000000,
        est_chunks: 8969,
        kind: "text",
      }) + "\n",
    );
    const result = run(dir, ["index"], {
      FAKE_PLAN_FILE: planFile,
      FAKE_CCC_CHUNK_DELTA: "1",
      FAKE_CCC_INDEX_SLEEP: "1",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("RESULT: INDEXED");
    expect(
      decodedJson(
        WrittenWatermarkSchema,
        await Bun.file(watermarkFilePath(dir)).text(),
      ).source,
    ).toBe("index");
  });

  test("index records a verified head:null watermark for a project with no git HEAD, and search then passes", () => {
    const dir = registerProject();

    const result = run(dir, ["index"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("NOTE:");
    expect(result.stderr).toContain("not inside a git repository");
    expect(result.stdout).toContain("RESULT: INDEXED");
    const written = readWrittenWatermark(dir);
    expect(written.head).toBeNull();
    expect(written.source).toBe("index");

    const search = run(dir, ["concept", "--query", "x"]);
    expect(search.code).toBe(0);
  });

  test("status reports a verified no-HEAD index as complete, matching concept freshness", () => {
    const dir = registerProject();
    expect(run(dir, ["index"]).code).toBe(0);

    const concept = run(dir, ["concept", "--query", "x"]);
    const status = run(dir, ["index", "--status"]);

    expect(concept.code).toBe(0);
    expect(concept.stdout).toContain("RESULT: PASS route=concept engine=ccc");
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(
      "state=complete daemon=idle built=none-verified gap=0 reindex=not-running",
    );
  });

  test("status does not report a no-HEAD watermark as indexed without ccc artifacts", () => {
    const dir = registerProject();
    writeWatermarkFile(dir, { head: null });

    const status = run(dir, ["index", "--status"]);

    expect(status.code).toBe(0);
    expect(status.stdout).toContain("state=stale");
    expect(status.stdout).not.toContain("state=complete");
    expect(status.stdout).not.toContain("built=none-verified");
  });

  // --- Item 5 regression: a structural git mutation landing DURING an in-flight `ccc index`. --

  test("index records the scan-start watermark when HEAD moves mid-scan", () => {
    const { dir, head: headBefore } = registerGitProject();

    const result = run(dir, ["index"], {
      FAKE_CCC_MUTATE_GIT_DURING_INDEX: "1",
    });

    const headAfter = gitCmd(dir, ["rev-parse", "HEAD"]).trim();
    expect(headAfter).not.toBe(headBefore); // the fake really did mutate git mid-run

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("recording the scan-start watermark");
    expect(readWrittenWatermark(dir).head).toBe(headBefore);
  });

  test("literal routes to fixed-string rg even in a ccc project", () => {
    const result = run(registerProject(), [
      "literal",
      "--query",
      "TODO",
      "--path",
      "src",
      "--glob",
      "*.ts",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("rg --fixed-strings");
    expect(result.log).toContain(
      "rg --fixed-strings --line-number --color never --no-config",
    );
    expect(result.log).toContain("--glob *.ts");
    expect(result.log).toContain("-- TODO src");
    expect(result.stdout).toContain("RESULT: PASS route=literal engine=rg");
  });

  test("exhaustive routes the regex to rg without fixed-string mode", () => {
    const result = run(registerProject(), [
      "exhaustive",
      "--query",
      "TODO|FIXME",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("rg --line-number");
    expect(result.log).toContain("rg --line-number --color never --no-config");
    expect(result.log).not.toContain("--fixed-strings");
    expect(result.log).toContain("-- TODO|FIXME .");
  });

  test("literal ignores RIPGREP_CONFIG_PATH while --hidden stays opt-in", () => {
    const project = registerProject();
    const hiddenPath = ".rr1-hidden/only-match.txt";
    const sentinel = "rr1-hidden-config-sentinel";
    mkdirSync(join(project, ".rr1-hidden"));
    writeFileSync(join(project, hiddenPath), `${sentinel}\n`);

    const sandbox = tempDir("repo-retrieve-rg-config-");
    const bin = join(sandbox, "bin");
    mkdirSync(bin);
    const rgPath = Bun.which("rg");
    const gitPath = Bun.which("git");
    expect(rgPath).not.toBeNull();
    expect(gitPath).not.toBeNull();
    if (rgPath === null || gitPath === null) return;
    symlinkSync(rgPath, join(bin, "rg"));
    symlinkSync(gitPath, join(bin, "git"));

    const configPath = join(sandbox, "rg.conf");
    writeFileSync(configPath, "--hidden\n");
    const home = join(sandbox, "home");
    const configHome = join(home, ".config");
    const stateHome = join(home, "state");
    const runtimeDir = join(home, "runtime");
    mkdirSync(configHome, { recursive: true });
    mkdirSync(stateHome);
    mkdirSync(runtimeDir);
    const childEnvironment = {
      PATH: bin,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      XDG_STATE_HOME: stateHome,
      XDG_RUNTIME_DIR: runtimeDir,
      RIPGREP_CONFIG_PATH: configPath,
      COCOINDEX_CODE_DB_PATH_MAPPING: "",
      REPO_RETRIEVE_AUTO_INDEX: "0",
      REPO_RETRIEVE_INDEX_WORKER: "0",
    };
    const invoke = (args: string[]) =>
      spawnSync(process.execPath, [ROUTER, ...args], {
        cwd: project,
        encoding: "utf8",
        timeout: 10_000,
        env: childEnvironment,
      });

    const withoutHidden = invoke(["literal", "--query", sentinel]);
    expect(withoutHidden.status).toBe(1);
    expect(withoutHidden.stdout).not.toContain(hiddenPath);

    const withHidden = invoke(["literal", "--query", sentinel, "--hidden"]);
    expect(withHidden.status).toBe(0);
    expect(withHidden.stdout).toContain(hiddenPath);
  });

  test("regex -i passes case-insensitivity through to rg", () => {
    const result = run(registerProject(), ["regex", "-i", "TODO|FIXME"]);

    expect(result.code).toBe(0);
    expect(result.log).toContain(
      "rg --line-number --color never --no-config --ignore-case",
    );
    expect(result.log).toContain("-- TODO|FIXME .");
  });

  test("a stale semantic route requests one detached reindex per rate window", async () => {
    const { dir } = registerGitProject();
    plantIndexArtifact(dir);
    writeWatermarkFile(dir, { head: "a".repeat(40) });
    const log = join(
      tmpdir(),
      `repo-retrieve-auto-index-${crypto.randomUUID()}.log`,
    );

    const first = run(dir, ["concept", "--query", "one"], {
      FAKE_SEARCH_LOG: log,
      REPO_RETRIEVE_AUTO_INDEX: "1",
      FAKE_CCC_INDEX_SLEEP: "1",
    });
    const second = run(dir, ["concept", "--query", "two"], {
      FAKE_SEARCH_LOG: log,
      REPO_RETRIEVE_AUTO_INDEX: "1",
      FAKE_CCC_INDEX_SLEEP: "1",
    });

    expect(first.code).toBe(3);
    expect(first.stderr).toMatch(
      /INDEX: stale since .*; reindex is running \(pid \d+\); check progress with 'rr index --status'/u,
    );
    expect(second.code).toBe(3);
    expect(second.stderr).toContain("reindex not requested by this call");
    await Bun.sleep(2_250);
    expect(readFileSync(log, "utf8").match(/ccc index\n/gu)?.length).toBe(1);
  });

  test("files routes to rg --files without a query", () => {
    const result = run(registerProject(), [
      "files",
      "--path",
      "agents",
      "--glob",
      "*.ts",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("rg --files");
    expect(result.log).toContain("rg --files --color never --no-config");
    expect(result.log).toContain("--glob *.ts");
    expect(result.log).toContain("agents");
  });

  test("structural routes to ccc grep with a fresh index", () => {
    const result = run(registerFreshGitProject().dir, [
      "structural",
      "--query",
      "foo(\\(ARGS*\\))",
      "--path",
      "src/**/*.ts",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("ccc grep foo(\\(ARGS*\\))");
    expect(result.log).toContain("--path src/**/*.ts");
    expect(result.stdout).toContain(
      "RESULT: PASS route=structural engine=ccc-grep",
    );
  });

  // --- Item 3 regressions: `ccc grep`'s real "No matches found." sentinel, not an idealized
  // empty stdout the tool never actually produces, must be read as NO_MATCH. This is THE defect:
  // real `ccc grep` (v0.2.41) exits 0 and prints exactly that sentence on a genuine no-match, so
  // the old check (`stdout.trim() === ""`) was never true and structural could never report
  // NO_MATCH — reproduced live against this repo with a guaranteed-absent by-example pattern. ---

  test("ccc grep's own literal 'No matches found.' sentinel is read as NO_MATCH, never PASS", () => {
    const result = run(
      registerFreshGitProject().dir,
      ["structural", "--query", "foo(\\(ARGS*\\))"],
      { FAKE_SEARCH_EMPTY: "1" },
    );

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).toContain(
      "RESULT: NO_MATCH route=structural engine=ccc-grep",
    );
    expect(result.stderr).toContain("ccc reported no matches");
  });

  test("structural is not spoofed by a real match whose own content contains the no-match sentence", () => {
    // A file containing the literal text "No matches found." (e.g. a string constant) must still
    // be reported as a real match when ccc grep actually matches it — a plain substring test on
    // the whole output would misreport this as NO_MATCH; exact whole-output equality does not,
    // because a real match's output always leads with a "path\nline| content" block.
    const result = run(
      registerFreshGitProject().dir,
      ["structural", "--query", "foo(\\(ARGS*\\))"],
      { FAKE_CCC_GREP_SPOOF: "1" },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "RESULT: PASS route=structural engine=ccc-grep",
    );
  });

  test("a genuinely empty ccc grep stdout is also read as NO_MATCH (defensive branch, not observed on real ccc)", () => {
    const result = run(
      registerFreshGitProject().dir,
      ["structural", "--query", "foo(\\(ARGS*\\))"],
      { FAKE_SEARCH_EMPTY: "1", FAKE_CCC_GREP_BLANK: "1" },
    );

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).toContain(
      "RESULT: NO_MATCH route=structural engine=ccc-grep",
    );
    expect(result.stderr).toContain("empty output is not PASS");
  });

  test("concept never degrades silently to rg outside a ccc project", () => {
    const result = run(tempDir("repo-retrieve-unregistered-"), [
      "concept",
      "--query",
      "semantic request",
    ]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("not ccc-registered");
    expect(result.log).toBe("");
  });

  test("symbol routes to Serena instead of pretending the shell can do it", () => {
    const result = run(registerProject(), [
      "symbol",
      "--query",
      "UserService.authorize",
    ]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Serena");
    expect(result.log).toBe("");
  });

  test("a hung ccc query exits 124", () => {
    const { dir } = registerFreshGitProject();
    const result = run(
      dir,
      ["concept", "--query", "semantic request", "--timeout-ms", "30"],
      { FAKE_CCC_SLEEP: "1" },
    );

    expect(result.code).toBe(124);
    expect(result.stderr).toContain("timed out");
  });

  test("Cleye strictFlags owns ordinary unknowns", () => {
    const result = run(registerProject(), [
      "literal",
      "--query",
      "needle",
      "--wat",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Error: Unknown flag: --wat.");
  });

  test("the __proto__ unknown-flag edge cannot bypass rejection", () => {
    const result = run(registerProject(), [
      "literal",
      "--query",
      "needle",
      "--__proto__",
    ]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown option '--__proto__'");
    expect(result.log).toBe("");
  });

  test("root help declares the complete route surface, and no longer lists the deleted stamp command", () => {
    const result = run(registerProject(), ["--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/usage:/iu);
    // Intent names (2026-10-01); the old engine names remain aliases (tested below).
    for (const name of [
      "about",
      "absent",
      "text",
      "regex",
      "files",
      "shape",
      "exists",
      "index",
    ])
      expect(result.stdout).toContain(name);
    expect(result.stdout).not.toMatch(/\bstamp\b/u);
    expect(result.log).toBe("");
  });

  test("the deleted stamp command is now an unknown route, not a usage form", () => {
    const result = run(registerProject(), ["stamp"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown route 'stamp'");
  });

  test("route-qualified help remains non-executing", () => {
    const result = run(registerProject(), ["literal", "--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--query");
    expect(result.stdout).toContain("--glob");
    expect(result.stdout).toContain("--timeout-ms");
    expect(result.log).toBe("");
  });

  test("Cleye help precedes ordinary strict-flag reporting", () => {
    const result = run(registerProject(), ["literal", "--help", "--wat"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/usage:/iu);
    expect(result.log).toBe("");
  });

  test("framework help bypasses positional execution", () => {
    const result = run(registerProject(), ["literal", "extra", "--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/usage:/iu);
    expect(result.log).toBe("");
  });

  for (const args of [
    ["literal", "--query", "   ", "--help"],
    ["literal", "-q", "first", "-q", "second", "--help"],
    ["battery", "-q", "first", "-q", "second", "--help"],
    ["concept", "-q", "needle", "-p", "src", "-p", "tests", "--help"],
    [
      "literal",
      "--query",
      "needle",
      "--count",
      "--files-with-matches",
      "--help",
    ],
  ] as const) {
    test("framework help bypasses route semantic execution", () => {
      const result = run(registerProject(), [...args]);

      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/usage:/iu);
      expect(result.log).toBe("");
    });
  }

  test("a flag belonging to another route is rejected", () => {
    // `--limit` moved from concept/battery-only to also cover literal/exhaustive
    // (2026-09-02, 0a's report: a broad regex on a large repo had no cap). `files` still
    // has no notion of a match count, so it stays the negative case here.
    const result = run(registerProject(), [
      "files",
      "--path",
      "cocoindex",
      "--limit",
      "3",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Error: Unknown flag: --limit.");
    expect(result.log).toBe("");
  });

  test("**literal/exhaustive now accept `--limit`**——rg の -m/--max-count へ渡す", () => {
    // WHY (2026-09-02、腕 0a の報告): concept/battery は最初から --limit を持つのに、
    //   語彙 route だけ rg の -m を露出していなかった。広い正規表現が大きな repo で
    //   無制限に一致を返しうる。
    const result = run(registerProject(), [
      "literal",
      "--query",
      "needle",
      "--limit",
      "3",
    ]);
    expect(result.stderr).not.toContain("Unknown flag");
  });

  test("files rejects search-result modifiers that would change rg mode", () => {
    const result = run(registerProject(), [
      "files",
      "--path",
      "cocoindex",
      "--count",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Error: Unknown flag: --count.");
    expect(result.log).toBe("");
  });

  test("an explicitly false ordinary unknown still reaches strictFlags", () => {
    const result = run(registerProject(), [
      "files",
      "--path",
      "cocoindex",
      "--count=false",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Error: Unknown flag: --count.");
    expect(result.log).toBe("");
  });

  for (const args of [
    ["concept", "--query", "needle", "--hidden=false", "--help"],
    ["--help", "--count=false"],
  ]) {
    test("Cleye help precedes explicitly false ordinary unknowns", () => {
      const result = run(registerProject(), args);

      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/usage:/iu);
      expect(result.log).toBe("");
    });
  }

  test("files still permits inventory-relevant hidden-file traversal", () => {
    const result = run(registerProject(), [
      "files",
      "--path",
      "cocoindex",
      "--hidden",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain(
      "rg --files --color never --no-config --hidden cocoindex",
    );
  });

  test("short aliases collect repeatable queries, paths, and globs", () => {
    const result = run(registerProject(), [
      "literal",
      "-q",
      "needle",
      "-p",
      "src",
      "-p",
      "tests",
      "-g",
      "*.ts",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("--glob *.ts");
    expect(result.log).toContain("-- needle src tests");
  });

  // --- --multiline / --multiline-dotall: exposed 2026-09-17 after a measured miss (soks corpus)
  // where hard-wrapped prose put a real line break inside the matched phrase, and rg's default
  // per-line matching made it invisible to both `literal` and `exhaustive`. These tests only
  // check the flag reaches rg's argv (fakeTools() never runs real rg) -- the claim that
  // `--multiline` alone does NOT retroactively make a literal string absorb a newline, and that a
  // wrap-tolerant match instead needs a regex query plus `-U --multiline-dotall`, was verified
  // separately against the REAL `rg` binary before this change shipped (see the comment on
  // rgFlags() in ../src/repo-retrieve.ts for the exact commands and results). ---
  test("--multiline reaches rg's argv on the literal route", () => {
    const result = run(registerProject(), [
      "literal",
      "--query",
      "needle",
      "--multiline",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("--multiline");
    expect(result.log).not.toContain("--multiline-dotall");
  });

  test("--multiline-dotall reaches rg's argv on the exhaustive route, alongside --multiline", () => {
    const result = run(registerProject(), [
      "exhaustive",
      "--query",
      "needle.?",
      "--multiline",
      "--multiline-dotall",
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("--multiline --multiline-dotall");
  });

  test("NO_MATCH on a lexical route names the line-wrap failure as distinct from a vocabulary miss", () => {
    const dir = registerProject();
    const result = run(dir, ["literal", "--query", "needle"], {
      FAKE_SEARCH_EXIT: "1",
    });

    expect(result.code).toBe(1);
    // The pre-existing vocabulary caveat stays -- this is an ADDITION, not a replacement (the two
    // failure modes have different remedies: paraphrase fixes one, a shorter re-query fixes the
    // other, and battery/concept fix neither of the wrap case).
    expect(result.stderr).toContain(
      "語彙で外しただけであって、不在の証明ではない",
    );
    expect(result.stderr).toContain("改行またぎの可能性");
    expect(result.stderr).toContain("--multiline");
    expect(result.stderr).toContain(
      `SCOPE: searched root=${dir}; paths outside it were NOT searched.`,
    );
  });

  test("regex NO_MATCH also names the searched root", () => {
    const dir = registerProject();
    const result = run(dir, ["regex", "needle.*"], { FAKE_SEARCH_EXIT: "1" });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `SCOPE: searched root=${dir}; paths outside it were NOT searched.`,
    );
  });

  test("lexical --path cannot widen the reported scope outside the selected repo", () => {
    const dir = registerProject();
    const result = run(dir, ["text", "needle", "--path", "../outside"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "--path must stay inside selected project root",
    );
    expect(result.log).toBe("");
  });

  test("a scratch-looking file glob names the repo scope and allowed outside-repo lookup", () => {
    const dir = registerProject();
    const result = run(dir, ["files", "**/concept_2610.9*"], {
      FAKE_SEARCH_EXIT: "1",
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `SCOPE: searched root=${dir}; paths outside it were NOT searched.`,
    );
    expect(result.stderr).toContain("/tmp/claude-<uid>/ and $TMPDIR");
    expect(result.stderr).toContain(
      "From outside any registered ccc project, plain fd/rg with an explicit path there is allowed.",
    );
  });

  for (const [route, flag, value] of [
    ["concept", "--limit", "0"],
    ["literal", "--timeout-ms", "NaN"],
    ["literal", "--context", "-1"],
  ] as const) {
    test(`${flag} rejects a non-positive or malformed integer`, () => {
      const result = run(registerProject(), [
        route,
        "--query",
        "needle",
        flag,
        value,
      ]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`${flag} must be a positive integer`);
      expect(result.log).toBe("");
    });
  }

  for (const [route, args, flag] of [
    ["literal", ["--query", "--help"], "--query"],
    ["literal", ["--query", "needle", "--path"], "--path"],
    ["files", ["--glob"], "--glob"],
  ] as const) {
    test(`${flag} rejects a missing value before help or execution`, () => {
      const result = run(registerProject(), [route, ...args]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`${flag} requires a value`);
      expect(result.log).toBe("");
    });
  }

  test("grep's order: first positional is the query, the rest are paths", () => {
    const positional = run(registerProject(), ["text", "needle"]);
    expect(positional.stderr).not.toContain("exactly one");
    expect(positional.stderr).toContain("ROUTE: literal");

    // With --query given, a positional is a path — not a second query.
    const withPath = run(registerProject(), [
      "literal",
      "src",
      "--query",
      "needle",
    ]);
    expect(withPath.stderr).not.toContain("exactly one");

    // Two queries are still a usage error for a single-query route.
    const two = run(registerProject(), ["literal", "-q", "a", "-q", "b"]);
    expect(two.code).toBe(2);
    expect(two.stderr).toContain("exactly one");
  });

  test("old engine names still route (aliases of the intent names)", () => {
    for (const [oldName, label] of [
      ["literal", "literal"],
      ["exhaustive", "exhaustive"],
    ] as const) {
      const r = run(registerProject(), [oldName, "--query", "needle"]);
      expect(r.stderr).toContain(`ROUTE: ${label}`);
    }
  });

  test("camelCase schema keys keep the kebab-case CLI spelling", () => {
    const result = run(registerProject(), [
      "literal",
      "--query",
      "needle",
      "--timeoutMs",
      "2000", // the spelling is under test, not the bound (30 ms timed out on macOS)
    ]);

    expect(result.code).toBe(0);
    expect(result.log).toContain("rg --fixed-strings");
  });

  // --- S0 characterization tests (2026-09-23): pin CURRENT behavior of branches that had zero
  // coverage before the structural/arity refactor below, because every existing test that
  // supplies the triggering input also passes --help, which short-circuits before the semantic
  // check runs. These exist so the refactor can be verified against a pinned baseline instead of
  // "still green" alone. ---

  for (const [route, queryArgs] of [
    ["concept", ["--query", "needle"]],
    ["battery", ["--query", "a", "--query", "b", "--query", "c"]],
    ["structural", ["--query", "needle"]],
  ] as const) {
    test(`${route} rejects more than one --path glob`, () => {
      // Note: runRoute's concept/battery arm interpolates `${rawRoute}` into this message while
      // the structural arm hardcodes the literal "structural" -- since rawRoute === "structural"
      // at that call site, both produce the identical string today. Pinned per-route (not
      // shared) so a later unification is provably message-preserving.
      const result = run(registerProject(), [
        route,
        ...queryArgs,
        "--path",
        "src",
        "--path",
        "tests",
      ]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        `${route} accepts at most one --path glob`,
      );
      expect(result.log).toBe("");
    });
  }

  for (const route of ["literal", "structural"] as const) {
    test(`${route} rejects zero --query values without --help`, () => {
      const result = run(registerProject(), [route]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        `${route} requires exactly one non-empty --query`,
      );
      expect(result.log).toBe("");
    });

    test(`${route} rejects two --query values without --help`, () => {
      const result = run(registerProject(), [
        route,
        "--query",
        "first",
        "--query",
        "second",
      ]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        `${route} requires exactly one non-empty --query`,
      );
      expect(result.log).toBe("");
    });

    test(`${route} rejects a whitespace-only --query without --help`, () => {
      const result = run(registerProject(), [route, "--query", "   "]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        `${route} requires exactly one non-empty --query`,
      );
      expect(result.log).toBe("");
    });
  }

  test("files route pins the exact glob-miss NO_MATCH line on a genuine rg exit 1", () => {
    const dir = registerProject();
    const result = run(dir, ["files"], {
      FAKE_SEARCH_EXIT: "1",
    });

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("RESULT: PASS");
    expect(result.stderr).toContain(
      `RESULT: NO_MATCH route=files engine=rg; glob に一致する path が無い(内容は見ていない)\n` +
        `SCOPE: searched root=${dir}; paths outside it were NOT searched.\n`,
    );
  });
});

describe("cccSearchPath converts --path to the glob SQLite GLOB sees", () => {
  // Every file under the fixture project; names carry GLOB metacharacters, spaces and
  // non-ASCII. The `*decoy` files would be matched by an unescaped pattern.
  const FILES = [
    "AGENTS.md",
    "a1.txt",
    "a1/decoy.md",
    "a[1].txt",
    "a[1]/inside.md",
    "a[/inside.md",
    "knowledge/note.md",
    "knowledge-missing-not-created.md",
    "q?/inside.md",
    "star*/inside.md",
    "star*.md",
    "starred/decoy.md",
    "x]y/inside.md",
    "x{y}/inside.md",
    "[bracket]/inside.md",
    "sp ace/inside.md",
    "日本語/inside.md",
    "soks-govern/src/commit.rs",
    "soks-govern/src/lib.rs",
  ];
  const project = mkdtempSync(join(tmpdir(), "rr-ccc-search-path-"));
  const outside = mkdtempSync(join(tmpdir(), "rr-ccc-search-path-outside-"));
  for (const file of FILES) {
    mkdirSync(join(project, dirname(file)), { recursive: true });
    writeFileSync(join(project, file), "");
  }
  mkdirSync(join(project, "knowledge"), { recursive: true });
  symlinkSync(outside, join(project, "escape"));
  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const under = (dir: string) => FILES.filter((f) => f.startsWith(`${dir}/`));
  const only = (file: string) => FILES.filter((f) => f === file);
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE f (p TEXT NOT NULL)");
  for (const file of FILES) sqlite.run("INSERT INTO f (p) VALUES (?)", [file]);
  const globRows = (pattern: string) => {
    const rows = z
      .array(z.object({ p: z.string() }))
      .safeParse(
        sqlite.query("SELECT p FROM f WHERE p GLOB ? ORDER BY p").all(pattern),
      );
    expect(rows.success).toBe(true);
    return rows.success ? rows.data.map((row) => row.p) : [];
  };

  const cases: { input: string; emitted: string; matches: string[] }[] = [
    // Project root: every path.
    { input: ".", emitted: "**", matches: FILES.toSorted() },
    { input: "./", emitted: "**", matches: FILES.toSorted() },
    // Plain existing directories, with and without trailing slash or ./ prefix.
    {
      input: "knowledge",
      emitted: "knowledge/**",
      matches: under("knowledge"),
    },
    {
      input: "knowledge/",
      emitted: "knowledge/**",
      matches: under("knowledge"),
    },
    {
      input: "./knowledge",
      emitted: "knowledge/**",
      matches: under("knowledge"),
    },
    {
      input: "soks-govern/src",
      emitted: "soks-govern/src/**",
      matches: under("soks-govern/src"),
    },
    // Directory names with GLOB metacharacters are literal.
    { input: "a[1]", emitted: "a[[]1]/**", matches: under("a[1]") },
    { input: "q?", emitted: "q[?]/**", matches: under("q?") },
    { input: "star*", emitted: "star[*]/**", matches: under("star*") },
    { input: "x]y", emitted: "x]y/**", matches: under("x]y") },
    { input: "x{y}", emitted: "x{y}/**", matches: under("x{y}") },
    {
      input: "[bracket]",
      emitted: "[[]bracket]/**",
      matches: under("[bracket]"),
    },
    { input: "a[", emitted: "a[[]/**", matches: under("a[") },
    { input: "sp ace", emitted: "sp ace/**", matches: under("sp ace") },
    { input: "日本語", emitted: "日本語/**", matches: under("日本語") },
    // Existing single files: plain names unchanged, literal metacharacters escaped.
    { input: "AGENTS.md", emitted: "AGENTS.md", matches: only("AGENTS.md") },
    {
      input: "soks-govern/src/commit.rs",
      emitted: "soks-govern/src/commit.rs",
      matches: only("soks-govern/src/commit.rs"),
    },
    { input: "a[1].txt", emitted: "a[[]1].txt", matches: only("a[1].txt") },
    { input: "star*.md", emitted: "star[*].md", matches: only("star*.md") },
    // Not an existing directory or file inside the project: the caller's pattern is kept.
    { input: "knowledge-missing/", emitted: "knowledge-missing/", matches: [] },
    { input: "../outside", emitted: "../outside", matches: [] },
    { input: "escape", emitted: "escape", matches: [] },
    {
      input: "soks-govern/src/*.rs",
      emitted: "soks-govern/src/*.rs",
      matches: ["soks-govern/src/commit.rs", "soks-govern/src/lib.rs"],
    },
  ];

  for (const c of cases) {
    test(`${JSON.stringify(c.input)} -> ${JSON.stringify(c.emitted)}`, async () => {
      const emitted = await cccSearchPath(project, c.input);
      expect(emitted).toBe(c.emitted);
      expect(globRows(emitted)).toEqual(c.matches);
    });
  }

  test("escapeGlobLiteral escapes only the GLOB operators [ * ? and leaves ] { } literal", () => {
    expect(escapeGlobLiteral("a[*?]b]{}")).toBe("a[[][*][?]]b]{}");
    expect(escapeGlobLiteral("plain name")).toBe("plain name");
  });
});
