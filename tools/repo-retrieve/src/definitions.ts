// `repo-retrieve definition` — "does this already exist?" answered as a few definition cards.
//
// WHY A SEPARATE ROUTE. `concept` ranks ccc's chunks: tests, comments, research records and copies
// compete with the code, and a chunk is a slice, not a function. Measured 2026-10-01 on a large repository
// (12 primitive needs, builder phrasing that does not name the function, EN + JA = 24
// queries): the correct definition reached the top 3 for 13/24 with `concept`; builders missed
// existing kernels and re-implemented them. This route searches DEFINITIONS only and reaches 21/24
// (README "Measurements").
//
// PIPELINE
//   1. catalog  ccc_defs.py (ccc's own scope + tree-sitter) extracts every function/type definition:
//               name, signature, attached doc, location, public-ness. One small markdown file per
//               definition goes into a private ccc project under ~/.cache/repo-retrieve/catalog/,
//               indexed by the same daemon and embedder as the repo itself. Kept fresh against the
//               working tree: nothing changed since the last build (git) → reuse; an admitted root
//               index can re-parse changed files and index the catalog through the same backend.
//   2. recall   ccc search over the catalog, 40 hits. A private helper (`_name`) hands its hit to
//               the public definition in the same file that calls it — the kernel is not the API.
//   3. rerank   the resident cross-encoder (rerank_server.py, socket-activated) scores each
//               candidate's name + signature + doc against the query: this is what closes the
//               Japanese/English gap and the builder-vs-docstring wording gap. Log-odds plus small
//               priors (public, documented, not private) decide ties among near-duplicates.
//               No reranker reachable (macOS, unit not enabled) → embedding order, said so.
//   4. answer   at most --limit cards; a best score under the threshold is NO_DEFINITION with the
//               nearest candidates shown, never a confident wrong answer.

import { failedAs, type RrFailure } from "#src/failures.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { typesafeKey } from "@dotfiles/shared/src/typesafe-key.ts";
import { requireExecutable, runChildCaptured } from "#src/child.ts";
import { cccBackend } from "#src/ccc-entry.ts";

export class RetrievalConfigInvalid extends TaggedError(
  "RetrievalConfigInvalid",
)<{
  message: string;
  cause?: unknown;
}> {}
export class CccInterpreterMissing extends TaggedError(
  "CccInterpreterMissing",
)<{
  message: string;
  cause?: unknown;
}> {}
export class CatalogFailed extends TaggedError("CatalogFailed")<{
  message: string;
  cause?: unknown;
}> {}
export class RecallFailed extends TaggedError("RecallFailed")<{
  message: string;
  cause?: unknown;
}> {}
export class DefinitionFailed extends TaggedError("DefinitionFailed")<{
  message: string;
  cause?: unknown;
}> {}

// One definition as ccc_defs.py writes it (see its `Record:` line); every file this module reads
// back — the extractor's cache and the catalog's records.json — is parsed with this schema.
const DefinitionSchema = z.object({
  name: z.string(),
  kind: z.string(),
  lang: z.string(),
  file: z.string(),
  start: z.number(),
  end: z.number(),
  signature: z.string(),
  doc: z.string(),
  body: z.string(),
  public: z.boolean(),
});
export type Definition = z.output<typeof DefinitionSchema>;

export type Card = Definition & { score: number; methods: number };

export type DefinitionAnswer = {
  cards: Card[];
  strength: "strong" | "likely" | "none" | "unranked"; // unranked: no judge answered, so no match/absence judgement
  best: number;
  reranked: boolean;
  judge: Judge | "none";
  catalogSize: number;
  notes: string[];
};

export type Judge = "jev" | "local";
type Thresholds = { strong: number; likely: number; hook: number };
type JevEndpoint = { url: string; model?: string; whenExhausted?: string };
export type RetrievalConfig = {
  recall: number;
  pool: number;
  priors: { public: number; documented: number; private: number; test: number };
  judge: Judge;
  jevEndpoint: JevEndpoint;
  noEgress: string[];
  thresholds: Record<Judge, Thresholds>;
};

function configuredString(
  value: unknown,
  key: string,
): Result<string | undefined, RrFailure> {
  if (value === undefined) return Result.ok(undefined);
  if (typeof value === "string") return Result.ok(value);
  return Result.err(
    new RetrievalConfigInvalid({
      message: `${key} must be a string when present`,
    }),
  );
}

const CONFIG = join(REPO_ROOT, "tools/repo-retrieve/retrieval.toml");
const JEV_TIMEOUT_MS = 20_000;
const JEV_RETRIES = 3; // 429 / 529, exponential backoff — the API reference's guidance

type Table = Record<string, unknown>;
const TableSchema = z.record(z.string(), z.unknown());
const asTable = (v: unknown): Table | undefined =>
  TableSchema.safeParse(v).data;
const NoEgressSchema = z.array(z.string());
const expandHome = (value: string): string =>
  value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
const definitionId = (index: number): string =>
  `C${String(index).padStart(2, "0")}`;
const clampProbability = (p: number): number =>
  Math.min(1 - 1e-4, Math.max(1e-4, p));

// retrieval.toml, validated: a wrong value names the key and stops, never a guessed default.
const pathExists = async (path: string): Promise<boolean> =>
  (
    await Result.tryPromise({
      try: () => access(path),
      catch: failedAs(CatalogFailed),
    })
  ).isOk();

export async function loadRetrievalConfig(
  path = CONFIG,
): Promise<Result<RetrievalConfig, RrFailure>> {
  const text = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: failedAs(RetrievalConfigInvalid),
  });
  if (text.isErr()) return Result.err(text.error);
  const parsed = Result.try({
    try: (): unknown => Bun.TOML.parse(text.value),
    catch: failedAs(RetrievalConfigInvalid),
  });
  if (parsed.isErr()) return Result.err(parsed.error);
  const parsedToml = parsed.value;
  const raw = asTable(parsedToml) ?? {};
  const d = asTable(raw["definition"]) ?? {};
  const fail = (key: string, want: string): RetrievalConfigInvalid =>
    new RetrievalConfigInvalid({
      message: `${path}: definition.${key} must be ${want}`,
    });
  const num = (
    t: Table,
    key: string,
    at: string,
  ): Result<number, RrFailure> => {
    const v = t[key];
    return typeof v === "number" && Number.isFinite(v)
      ? Result.ok(v)
      : Result.err(fail(`${at}${key}`, "a finite number"));
  };
  const count = (key: string): Result<number, RrFailure> => {
    const v = d[key];
    return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 200
      ? Result.ok(v)
      : Result.err(fail(key, "an integer in 1..200"));
  };
  const table = (t: unknown, key: string): Result<Table, RrFailure> => {
    const value = asTable(t);
    return value === undefined
      ? Result.err(fail(key, "a table"))
      : Result.ok(value);
  };

  const recallCount = count("recall");
  if (recallCount.isErr()) return Result.err(recallCount.error);
  const pool = count("pool");
  if (pool.isErr()) return Result.err(pool.error);
  if (pool.value > recallCount.value)
    return Result.err(fail("pool", `at most recall (${recallCount.value})`));

  const p = table(d["priors"], "priors");
  if (p.isErr()) return Result.err(p.error);
  const publicPrior = num(p.value, "public", "priors.");
  if (publicPrior.isErr()) return Result.err(publicPrior.error);
  const documentedPrior = num(p.value, "documented", "priors.");
  if (documentedPrior.isErr()) return Result.err(documentedPrior.error);
  const privatePrior = num(p.value, "private", "priors.");
  if (privatePrior.isErr()) return Result.err(privatePrior.error);
  const testPrior = num(p.value, "test", "priors.");
  if (testPrior.isErr()) return Result.err(testPrior.error);
  const priors = {
    public: publicPrior.value,
    documented: documentedPrior.value,
    private: privatePrior.value,
    test: testPrior.value,
  };

  const judgeValue = d["judge"];
  if (judgeValue !== "jev" && judgeValue !== "local")
    return Result.err(fail("judge", '"jev" or "local"'));
  const judge: Judge = judgeValue === "jev" ? "jev" : "local";
  const endpoints = table(d["jev_endpoints"], "jev_endpoints");
  if (endpoints.isErr()) return Result.err(endpoints.error);
  const providerValue = d["jev_provider"];
  const provider =
    typeof providerValue === "string" ? providerValue : undefined;
  if (provider === undefined)
    return Result.err(fail("jev_provider", "a configured provider"));
  const e = asTable(endpoints.value[provider]);
  if (e === undefined)
    return Result.err(
      fail(
        "jev_provider",
        `one of [definition.jev_endpoints.*] (${Object.keys(endpoints.value).join(", ")})`,
      ),
    );
  const urlValue = e["url"];
  const url = typeof urlValue === "string" ? urlValue : undefined;
  if (url === undefined)
    return Result.err(fail(`jev_endpoints.${provider}.url`, "an https:// URL"));
  if (!url.startsWith("https://"))
    return Result.err(fail(`jev_endpoints.${provider}.url`, "an https:// URL"));
  const model = configuredString(e["model"], `jev_endpoints.${provider}.model`);
  if (model.isErr()) return Result.err(model.error);
  const whenExhausted = configuredString(
    e["when_exhausted"],
    `jev_endpoints.${provider}.when_exhausted`,
  );
  if (whenExhausted.isErr()) return Result.err(whenExhausted.error);
  const jevEndpoint: JevEndpoint = { url };
  if (model.value !== undefined) jevEndpoint.model = model.value;
  if (whenExhausted.value !== undefined)
    jevEndpoint.whenExhausted = whenExhausted.value;

  const noEgress = NoEgressSchema.safeParse(d["no_egress"]);
  const noEgressPaths = noEgress.success ? noEgress.data : undefined;
  if (noEgressPaths === undefined)
    return Result.err(fail("no_egress", "a list of paths"));

  const ths = table(d["thresholds"], "thresholds");
  if (ths.isErr()) return Result.err(ths.error);
  const thresholdsOf = (j: Judge): Result<Thresholds, RrFailure> => {
    const t = table(ths.value[j], `thresholds.${j}`);
    if (t.isErr()) return Result.err(t.error);
    const at = `thresholds.${j}.`;
    const strong = num(t.value, "strong", at);
    if (strong.isErr()) return Result.err(strong.error);
    const likely = num(t.value, "likely", at);
    if (likely.isErr()) return Result.err(likely.error);
    const hook = num(t.value, "hook", at);
    if (hook.isErr()) return Result.err(hook.error);
    const th = { strong: strong.value, likely: likely.value, hook: hook.value };
    // Ordered bands: below likely = absent, likely..strong = read first, strong.. = this one.
    if (!(th.likely < th.strong))
      return Result.err(fail(`${at}likely`, "below strong"));
    if (!(th.hook >= th.strong))
      return Result.err(fail(`${at}hook`, "at least strong"));
    return Result.ok(th);
  };
  const jevThresholds = thresholdsOf("jev");
  if (jevThresholds.isErr()) return Result.err(jevThresholds.error);
  const localThresholds = thresholdsOf("local");
  if (localThresholds.isErr()) return Result.err(localThresholds.error);
  const thresholds: Record<Judge, Thresholds> = {
    jev: jevThresholds.value,
    local: localThresholds.value,
  };

  return Result.ok({
    recall: recallCount.value,
    pool: pool.value,
    priors,
    judge,
    jevEndpoint,
    noEgress: noEgressPaths.map((entry) => expandHome(entry)),
    thresholds,
  });
}

async function judgeFor(project: string, cfg: RetrievalConfig): Promise<Judge> {
  const real = await realpath(project);
  const blocked = cfg.noEgress.some(
    (p) => real === p || real.startsWith(`${p.replace(/\/$/u, "")}/`),
  );
  return blocked ? "local" : cfg.judge;
}
const RERANK_TIMEOUT_MS = 45_000; // first query after idle loads the model (~16 s measured)
const SCRIPT = join(import.meta.dir, "ccc_defs.py");

export const catalogDir = async (project: string): Promise<string> =>
  join(
    homedir(),
    ".cache/repo-retrieve/catalog",
    createHash("sha1")
      .update(await realpath(project))
      .digest("hex")
      .slice(0, 16),
  );

const MetaSchema = z.object({
  project: z.string(),
  head: z.string().nullable(),
  files: z.record(z.string(), z.string()), // code file -> "size mtimeMs" when last parsed
  checkedAt: z.number(), // epoch ms of the last full (git) check
  builtAt: z.string(),
  count: z.number(),
});
type Meta = z.output<typeof MetaSchema>;
const SCAN_EVERY_MS = 60_000;

// The interpreter that can import cocoindex: the uv-owned backend's shebang, even when the
// installed public entry is a Bun wrapper.
export async function cccPython(
  entry: string,
): Promise<Result<string, RrFailure>> {
  const backend = await Result.tryPromise({
    try: () => cccBackend(entry),
    catch: failedAs(CccInterpreterMissing),
  });
  if (backend.isErr()) return Result.err(backend.error);
  const resolved = await Result.tryPromise({
    try: () => realpath(backend.value),
    catch: failedAs(CccInterpreterMissing),
  });
  if (resolved.isErr()) return Result.err(resolved.error);
  const shebangLine = await Result.tryPromise({
    try: async () =>
      (await readFile(resolved.value, "utf8")).split("\n", 1)[0] ?? "",
    catch: failedAs(CccInterpreterMissing),
  });
  if (shebangLine.isErr()) return Result.err(shebangLine.error);
  const py = shebangLine.value.startsWith("#!/")
    ? shebangLine.value.slice(2).trim()
    : "";
  return /\/python[0-9.]*$/u.test(py)
    ? Result.ok(py)
    : Result.err(
        new CccInterpreterMissing({
          message: `cannot find ccc's Python interpreter (shebang of ${resolved.value})`,
        }),
      );
}

async function git(project: string, args: string[]): Promise<string | null> {
  const result = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        ["git", "--no-optional-locks", "-C", project, ...args],
        15_000,
        false,
      ),
    catch: failedAs(CatalogFailed),
  });
  return result.match({
    ok: (r) => (r.exitCode === 0 ? r.stdout : null),
    err: () => null,
  });
}

// Paths that may differ from what the catalog was built from: commits since its HEAD plus the
// uncommitted and untracked files now. null = cannot tell (no git / no previous build) → rebuild.
async function changedSince(
  project: string,
  head: string | null,
): Promise<string[] | null> {
  if (head === null) return null;
  const committed = await git(project, ["diff", "--name-only", head, "HEAD"]);
  const dirty = await git(project, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  if (committed === null || dirty === null) return null;
  return [
    ...committed.split("\n"),
    ...dirty.split("\n").map((l) => l.slice(3).split(" -> ").at(-1) ?? ""),
  ].filter((p) => /\.(jl|py|ts|tsx|js|mjs|rs)$/u.test(p));
}

function mdText(d: Definition): string {
  // No line numbers: an edit above a definition must not change its text and force a re-embed.
  return [
    `# ${d.name}`,
    `${d.kind} (${d.lang}) in ${d.file}`,
    d.signature,
    "",
    d.doc,
    "",
    d.body,
  ].join("\n");
}

const mdName = (text: string) =>
  `${createHash("sha1").update(text).digest("hex").slice(0, 20)}.md`;

// A JSON file's content, decoded and validated by the caller's schema in one zod step. A file that
// does not match is an error NAMING the file (callers already treat an error here as "no catalog").
async function readJsonOf<S extends z.ZodType>(
  schema: S,
  path: string,
): Promise<Result<z.output<S>, RrFailure>> {
  const text = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: failedAs(CatalogFailed),
  });
  if (text.isErr()) return Result.err(text.error);
  const parsed = jsonOf(schema).safeParse(text.value);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(
        new CatalogFailed({ message: `${path}: ${parsed.error.message}` }),
      );
}

const DefsCacheSchema = z.object({
  files: z.record(
    z.string(),
    z.object({
      records: z.array(DefinitionSchema),
      publics: z.array(z.string()),
    }),
  ),
});
const RecordsSchema = z.record(z.string(), z.array(DefinitionSchema));

async function loadDefinitions(cachePath: string): Promise<
  Result<
    {
      defs: Definition[];
      files: string[];
    },
    RrFailure
  >
> {
  const cache = await readJsonOf(DefsCacheSchema, cachePath);
  if (cache.isErr()) return Result.err(cache.error);
  const publics = new Set(
    Object.values(cache.value.files).flatMap((f) => f.publics),
  );
  const defs = Object.values(cache.value.files).flatMap((f) =>
    f.records.map((r) => ({ ...r, public: r.public || publics.has(r.name) })),
  );
  return Result.ok({ defs, files: Object.keys(cache.value.files) });
}

const statKey = async (project: string, rel: string): Promise<string> => {
  const result = await Result.tryPromise({
    try: () => stat(join(project, rel)),
    catch: failedAs(CatalogFailed),
  });
  return result.isOk()
    ? `${result.value.size} ${result.value.mtimeMs}`
    : "gone";
};

type Catalog = {
  dir: string;
  defs: Definition[];
  byFile: Map<string, Definition[]>;
};

// Bring the catalog to the working tree. Returns the definitions and the catalog dir.
//
// Two depths of check, because `git status` alone costs ~1 s on a large tree (611
// dirty paths, measured 2026-10-01) and every query would pay it:
//   fast  same HEAD, last full check < SCAN_EVERY_MS ago → stat only the code files already in the
//         catalog (~500 stats, a few ms); re-parse the ones that changed.
//   full  otherwise → git names every path that may differ (commits since the last build, dirty
//         and untracked files); re-parse those (or walk the whole scope with no previous build).
// So an edited known file is always current; a brand-new file joins within SCAN_EVERY_MS.
export async function refreshCatalog(
  project: string,
  notes: string[],
  admittedBackend?: string,
): Promise<Result<Catalog, RrFailure>> {
  const dir = await catalogDir(project);
  const metaPath = join(dir, "catalog.json");
  const recordsPath = join(dir, "records.json");
  const pendingPath = join(dir, "index-pending");
  const pending = await pathExists(pendingPath);
  const meta = (await readJsonOf(MetaSchema, metaPath)).match({
    ok: (value) => value,
    err: () => null,
  });
  const head = (await git(project, ["rev-parse", "HEAD"]))?.trim() ?? null;
  const now = Temporal.Now.instant().epochMilliseconds;
  const recent =
    meta !== null &&
    (await pathExists(recordsPath)) &&
    meta.head === head &&
    now - meta.checkedAt < SCAN_EVERY_MS;

  let only: string[] | null = null;
  let checkedAt = now;
  if (recent) {
    const scanned = await Promise.all(
      Object.entries(meta.files).map(async ([rel, key]) =>
        (await statKey(project, rel)) === key ? null : rel,
      ),
    );
    only = scanned.flatMap((rel) => (rel === null ? [] : [rel]));
    checkedAt = meta.checkedAt;
  } else if (meta !== null && (await pathExists(recordsPath))) {
    only = await changedSince(project, meta.head);
  }
  if (only?.length === 0 && !pending) return readCatalog(dir);
  if (admittedBackend === undefined)
    return Result.err(
      new CatalogFailed({
        message:
          "definition catalog needs refresh; retry the root's admitted indexing operation",
      }),
    );
  const rebuiltResult = await rebuild(dir, project, only, admittedBackend);
  if (rebuiltResult.isErr()) return Result.err(rebuiltResult.error);
  const rebuilt = rebuiltResult.value;
  const fileKeys = await Promise.all(
    rebuilt.files.map(
      async (rel) => [rel, await statKey(project, rel)] as const,
    ),
  );
  const files = Object.fromEntries(fileKeys);
  const written = await writeAtomic(
    metaPath,
    JSON.stringify({
      project,
      head,
      files,
      checkedAt,
      builtAt: Temporal.Now.instant().toString(),
      count: rebuilt.count,
    } satisfies Meta),
  );
  if (written.isErr()) return Result.err(written.error);
  notes.push(
    `catalog ${meta !== null ? "refreshed" : "built"}: ${rebuilt.count} definitions` +
      (only === null ? " (full scan)" : ` (${only.length} changed path(s))`),
  );
  return readCatalog(dir);
}

async function readCatalog(dir: string): Promise<Result<Catalog, RrFailure>> {
  const records = await readJsonOf(RecordsSchema, join(dir, "records.json"));
  if (records.isErr()) return Result.err(records.error);
  const byFile = new Map(Object.entries(records.value));
  return Result.ok({ dir, defs: [...byFile.values()].flat(), byFile });
}

// Re-extract (changed files only — ccc_defs.py keeps a per-file cache), rewrite the catalog's
// entries, and index it. Files are content-named, so unchanged definitions are never re-embedded.
async function rebuild(
  dir: string,
  project: string,
  only: string[] | null,
  backend: string,
): Promise<Result<{ count: number; files: string[] }, RrFailure>> {
  const cachePath = join(dir, "defs-cache.json");
  const onlyPath = join(dir, `only.${process.pid}.json`);
  const setup = await Result.tryPromise({
    try: async () => {
      if (only !== null) await writeFile(onlyPath, JSON.stringify(only));
      await mkdir(join(dir, "defs"), { recursive: true });
      await mkdir(join(dir, ".cocoindex_code"), { recursive: true });
      const settings = join(dir, ".cocoindex_code/settings.yml");
      if (!(await pathExists(settings))) {
        await writeFile(
          settings,
          "include_patterns:\n- 'defs/**/*.md'\nexclude_patterns:\n- '**/.cocoindex_code'\n",
        );
      }
    },
    catch: failedAs(CatalogFailed),
  });
  if (setup.isErr()) return Result.err(setup.error);
  const onlyArgs =
    only !== null && (await pathExists(cachePath)) ? ["--only", onlyPath] : [];
  const executable = requireExecutable("ccc");
  if (executable.isErr()) return Result.err(executable.error);
  const python = await cccPython(executable.value);
  if (python.isErr()) return Result.err(python.error);
  const extract = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        [python.value, SCRIPT, project, cachePath, cachePath, ...onlyArgs],
        600_000,
        false,
      ),
    catch: failedAs(CatalogFailed),
  });
  if (extract.isErr()) return Result.err(extract.error);
  const cleanup = await Result.tryPromise({
    try: async () => {
      if (only !== null && (await pathExists(onlyPath))) await unlink(onlyPath);
    },
    catch: failedAs(CatalogFailed),
  });
  if (cleanup.isErr()) return Result.err(cleanup.error);
  if (extract.value.exitCode !== 0)
    return Result.err(
      new CatalogFailed({
        message: `ccc_defs.py failed: ${extract.value.stderr.trim().slice(-400)}`,
      }),
    );
  const definitions = await loadDefinitions(cachePath);
  if (definitions.isErr()) return Result.err(definitions.error);
  const { defs, files } = definitions.value;
  const wanted = new Map<string, Definition[]>();
  let written = 0;
  // Set before touching generated entries: interruption or failed indexing must survive a retry.
  const pendingPath = join(dir, "index-pending");
  const wasPending = await pathExists(pendingPath);
  const marked = await writeAtomic(pendingPath, "pending\n");
  if (marked.isErr()) return Result.err(marked.error);
  const generated = await Result.tryPromise({
    try: async () => {
      for (const d of defs) {
        const text = mdText(d);
        const name = mdName(text);
        wanted.set(name, [...(wanted.get(name) ?? []), d]);
        const path = join(dir, "defs", name);
        if (await pathExists(path)) continue;
        await writeFile(path, text);
        written += 1;
      }
      const stale = (await readdir(join(dir, "defs"))).filter(
        (f) => !wanted.has(f),
      );
      for (const f of stale) await unlink(join(dir, "defs", f));
      return stale;
    },
    catch: failedAs(CatalogFailed),
  });
  if (generated.isErr()) return Result.err(generated.error);
  const stale = generated.value;
  const recordsWrite = await writeAtomic(
    join(dir, "records.json"),
    JSON.stringify(Object.fromEntries(wanted)),
  );
  if (recordsWrite.isErr()) return Result.err(recordsWrite.error);
  // An edit that only moved definitions (line numbers live in records.json, not in the indexed
  // text) changes no catalog file: nothing to embed, no daemon round trip.
  if (written + stale.length > 0 || wasPending) {
    const index = await Result.tryPromise({
      try: () => runChildCaptured([backend, "index"], 900_000, false, dir),
      catch: failedAs(CatalogFailed),
    });
    if (index.isErr()) return Result.err(index.error);
    if (index.value.exitCode !== 0)
      return Result.err(
        new CatalogFailed({
          message: `catalog index failed: ${index.value.stderr.trim().slice(-400)}`,
        }),
      );
  }
  const cleared = await Result.tryPromise({
    try: () => unlink(pendingPath),
    catch: failedAs(CatalogFailed),
  });
  if (cleared.isErr()) return Result.err(cleared.error);
  return Result.ok({ count: defs.length, files });
}

// A reader in another session must never see half a file.
async function writeAtomic(
  path: string,
  text: string,
): Promise<Result<void, RrFailure>> {
  const tmp = `${path}.${process.pid}.tmp`;
  return Result.tryPromise({
    try: async () => {
      await writeFile(tmp, text);
      await rename(tmp, path);
    },
    catch: failedAs(CatalogFailed),
  });
}

// ccc search --json: only the path is read; the rest of each result is ignored.
const SearchSchema = z.object({
  results: z.array(z.object({ file_path: z.string() })),
});
type Hit = z.output<typeof SearchSchema>["results"][number];

async function recall(
  dir: string,
  query: string,
  limit: number,
): Promise<Result<Hit[], RrFailure>> {
  const ccc = requireExecutable("ccc");
  if (ccc.isErr()) return Result.err(ccc.error);
  const result = await Result.tryPromise({
    try: () =>
      runChildCaptured(
        [ccc.value, "search", "--json", "--limit", String(limit), query],
        120_000,
        false,
        dir,
      ),
    catch: failedAs(RecallFailed),
  });
  if (result.isErr()) return Result.err(result.error);
  const r = result.value;
  if (r.exitCode !== 0)
    return Result.err(
      new RecallFailed({
        message: `catalog search failed: ${r.stderr.trim().slice(-400)}`,
      }),
    );
  const found = jsonOf(SearchSchema).safeParse(r.stdout);
  return found.success
    ? Result.ok(found.data.results)
    : Result.err(
        new RecallFailed({
          message: `catalog search printed no result list: ${found.error.message}`,
        }),
      );
}

const rerankSocket = (): string =>
  join(homedir(), ".cache/repo-retrieve/rerank.sock");

export type RerankResult =
  | { scores: number[]; reason?: undefined }
  | { reason: string; scores?: undefined };

// rerank_server.py's one-line reply. A field of the wrong type counts as absent.
const optionalParsed = <S extends z.ZodType>(schema: S) =>
  z
    .unknown()
    .transform((value): z.output<S> | undefined => {
      const parsed = schema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    })
    .optional();

const RerankReplySchema = z.object({
  scores: optionalParsed(z.array(z.number())),
  error: optionalParsed(z.string()),
});

// One request to the resident reranker. A `reason` means the caller ranks by embeddings and says why.
export async function rerank(
  query: string,
  docs: string[],
): Promise<RerankResult> {
  if (!(await pathExists(rerankSocket())))
    return { reason: "reranker socket absent (enable: mise run wsl:rerank)" };
  const { promise, resolve } = Promise.withResolvers<RerankResult>();
  let reply = "";
  let settled = false;
  const timer = setTimeout(() => {
    done({ reason: `no answer within ${RERANK_TIMEOUT_MS} ms` });
  }, RERANK_TIMEOUT_MS);
  function done(v: RerankResult): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(v);
  }
  const finish = () => {
    const line = reply.split("\n", 1)[0] ?? "";
    const r = jsonOf(RerankReplySchema).safeParse(line).data;
    if (r?.scores !== undefined && r.scores.length === docs.length) {
      done({ scores: r.scores });
      return;
    }
    done({
      reason:
        r?.error !== undefined
          ? `reranker: ${r.error}`
          : "reranker closed without an answer",
    });
  };
  // A large request does not fit one write: Bun's socket.write sends what the kernel buffer takes
  // and returns that count; the rest goes out on `drain` (measured 2026-10-01: 30 candidates were
  // silently cut, the server never saw the newline, every rerank failed).
  let pending = Buffer.from(`${JSON.stringify({ query, docs })}\n`);
  const flush = (s: { write: (b: Buffer) => number }): void => {
    const n = s.write(pending);
    pending = pending.subarray(n);
  };
  const connected = await Result.tryPromise({
    try: () =>
      Bun.connect({
        unix: rerankSocket(),
        socket: {
          open: flush,
          drain: (s) => {
            if (pending.length > 0) flush(s);
          },
          data: (s, chunk) => {
            reply += chunk.toString();
            if (!reply.includes("\n")) return;
            finish();
            s.end();
          },
          close: () => {
            finish();
          },
          error: (_s, e) => {
            done({ reason: `reranker socket error: ${String(e)}` });
          },
        },
      }),
    catch: failedAs(CatalogFailed),
  });
  if (connected.isErr())
    done({
      reason: `cannot connect to the reranker: ${String(connected.error.cause)}`,
    });
  return promise;
}

const rerankText = (d: Definition) =>
  `${d.name}\n${d.signature.slice(0, 200)}\n${d.doc.slice(0, 500)}`;
// Internal by convention: a leading underscore, or a kernel/impl/inner suffix (the GPU kernel or
// worker a public entry point launches — `residual_add_flag_kernel!` behind `residual_add_flag!`).
export const isPrivate = (d: Pick<Definition, "name">) =>
  d.name.startsWith("_") || /_(kernel|impl|inner|helper)!?$/u.test(d.name);
const key = (d: Definition) => `${d.file}:${d.start}`;

// `refresh: false` serves the catalog as it stands (the PostToolUse hook: it must not pay a
// re-parse + re-index inside an edit, and the definition it checks is the new one, not in there).
// No catalog yet → empty answer, never a build.
export async function findDefinitions(
  project: string,
  query: string,
  limit: number,
  exclude?: (d: Definition) => boolean,
  refresh = true,
): Promise<Result<DefinitionAnswer, RrFailure>> {
  const notes: string[] = [];
  const catalogPath = await catalogDir(project);
  if (!refresh && !(await pathExists(join(catalogPath, "records.json")))) {
    return Result.ok({
      cards: [],
      strength: "none",
      best: -99,
      reranked: false,
      judge: "none",
      catalogSize: 0,
      notes: ["no catalog yet"],
    });
  }
  const catalog = refresh
    ? await refreshCatalog(project, notes)
    : await readCatalog(catalogPath);
  if (catalog.isErr()) return Result.err(catalog.error);
  const { dir, defs, byFile } = catalog.value;
  const cfg = await loadRetrievalConfig();
  if (cfg.isErr()) return Result.err(cfg.error);
  const hits = await recall(dir, query, cfg.value.recall);
  if (hits.isErr()) return Result.err(hits.error);

  const owners = ownersOf(defs);
  const order = candidates(hits.value, byFile, owners, exclude).slice(
    0,
    cfg.value.pool,
  );
  const judged = await Result.tryPromise({
    try: async () =>
      judgeCandidates(
        query,
        order.map((definition) => rerankText(definition)),
        await judgeFor(project, cfg.value),
        cfg.value.jevEndpoint,
        notes,
      ),
    catch: failedAs(DefinitionFailed),
  });
  if (judged.isErr()) return Result.err(judged.error);
  const { judge, result } = judged.value;
  const scores = result.scores ?? null;
  const reranked = scores !== null;
  if (result.reason !== undefined)
    notes.push(`embedding order only — ${result.reason}`);
  // Unjudged: a descending stand-in keeps embedding order; strength is "unranked" regardless.
  const raw = scores ?? order.map((_, i) => order.length - i);
  const ranked = toCards(
    order,
    finalScores(order, raw, owners, cfg.value.priors),
  ).slice(0, limit);
  const best = ranked[0]?.score ?? -99;
  return Result.ok({
    cards: ranked,
    strength: strengthOf(best, reranked, cfg.value.thresholds[judge]),
    best,
    reranked,
    judge: reranked ? judge : "none",
    catalogSize: defs.length,
    notes,
  });
}

// The configured judge; Jev failing (network, quota, bad key) falls back to the local reranker and
// says so — the answer never silently loses its judgement.
async function judgeCandidates(
  query: string,
  docs: string[],
  preferred: Judge,
  jevEndpoint: JevEndpoint,
  notes: string[],
): Promise<{ judge: Judge; result: RerankResult }> {
  if (docs.length === 0) return { judge: preferred, result: { scores: [] } };
  if (preferred === "jev") {
    const jev = await judgeJev(query, docs, jevEndpoint);
    if (jev.scores !== undefined) return { judge: "jev", result: jev };
    notes.push(`Jev unavailable (${jev.reason}); local reranker instead`);
  }
  return { judge: "local", result: await rerank(query, docs) };
}

// The Jev answer: only each slot's `noul` probability is read.
const JevAnswerSchema = z.object({
  answers: z.record(z.string(), z.object({ noul: z.unknown() })).optional(),
});

// One request: every candidate is one `noul` question about its own slot of the state. Jev's
// probabilities are calibrated; they come back as log-odds so the priors and thresholds share the
// local judge's scale. The candidate text (name, signature, first doc lines) is what leaves the
// machine — never file bodies.
export async function judgeJev(
  query: string,
  docs: string[],
  endpoint: JevEndpoint,
): Promise<RerankResult> {
  // One key lookup for every Jev caller (tools/shared/src/typesafe-key.ts: env, then fnox, then the
  // dotenv file). This file had its own copy without fnox, so on a machine whose key lives in fnox
  // `rr` reported "Jev unavailable" while agx used Jev (2026-10-06).
  const lookup = typesafeKey();
  if (!lookup.ok) return { reason: lookup.reason };
  const apiKey = lookup.key;
  const body = JSON.stringify({
    ...(endpoint.model === undefined ? {} : { model: endpoint.model }),
    state: Object.fromEntries(docs.map((d, i) => [definitionId(i), d])),
    questions: Object.fromEntries(
      docs.map((_, i) => [
        definitionId(i),
        {
          type: "noul",
          instructions: `Does the code definition ${definitionId(i)} already implement what this developer needs: "${query}"?`,
        },
      ]),
    ),
  });
  for (let attempt_ = 0; attempt_ <= JEV_RETRIES; attempt_ += 1) {
    const response = await Result.tryPromise({
      try: () =>
        fetch(endpoint.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(JEV_TIMEOUT_MS),
        }),
      catch: failedAs(CatalogFailed),
    });
    if (response.isErr())
      return { reason: `request failed: ${String(response.error.cause)}` };
    const res = response.value;
    const status = res.status;
    if ((status === 429 || status === 529) && attempt_ < JEV_RETRIES) {
      await Bun.sleep(500 * 2 ** attempt_);
      continue;
    }
    const provider = new URL(endpoint.url).host;
    if (status === 401)
      return {
        reason: `HTTP 401 at ${provider}: the key is not this provider's (retrieval.toml jev_provider)`,
      };
    if (status === 402)
      return {
        reason: `HTTP 402 at ${provider}: no credit left — ${endpoint.whenExhausted ?? "top up"}`,
      };
    if (status !== 200) return { reason: `HTTP ${status} at ${provider}` };
    const answerText = await Result.tryPromise({
      try: () => res.text(),
      catch: failedAs(CatalogFailed),
    });
    const answered = answerText.match({ ok: (text) => text, err: () => "" });
    const json = jsonOf(JevAnswerSchema).safeParse(answered).data;
    const ps = docs.map((_, i) => json?.answers?.[definitionId(i)]?.noul);
    const numbers = ps.flatMap((p) => (typeof p === "number" ? [p] : []));
    if (numbers.length !== ps.length) return { reason: "malformed answer" };
    return {
      scores: numbers.map((p) =>
        Math.log(clampProbability(p) / (1 - clampProbability(p))),
      ),
    };
  }
  return { reason: "still rate-limited after retries" };
}

// private helper key -> the public definitions in its file whose body calls it.
function ownersOf(defs: Definition[]): Map<string, Definition[]> {
  const publicByFile = new Map<string, Definition[]>();
  for (const d of defs)
    if (!isPrivate(d))
      publicByFile.set(d.file, [...(publicByFile.get(d.file) ?? []), d]);
  const out = new Map<string, Definition[]>();
  for (const d of defs) {
    if (!isPrivate(d)) continue;
    const os = (publicByFile.get(d.file) ?? []).filter((o) =>
      o.body.includes(d.name),
    );
    if (os.length > 0) out.set(key(d), os);
  }
  return out;
}

// Embedding order, each definition once; a private helper also nominates its owners.
function candidates(
  hits: Hit[],
  byFile: Map<string, Definition[]>,
  owners: Map<string, Definition[]>,
  exclude?: (d: Definition) => boolean,
): Definition[] {
  const order: Definition[] = [];
  const seen = new Set<string>();
  const add = (d: Definition) => {
    if (seen.has(key(d)) || exclude?.(d) === true) return;
    seen.add(key(d));
    order.push(d);
  };
  const entries = hits.flatMap(
    (h) => byFile.get(h.file_path.split("/").at(-1) ?? "") ?? [],
  );
  for (const d of entries) {
    add(d);
    for (const o of owners.get(key(d)) ?? []) add(o);
  }
  return order;
}

// A helper defined in a test file is rarely the thing to reuse.
export const isTest = (d: Pick<Definition, "file">) =>
  /(^|\/)(tests?|spec|__tests__)\/|[._-]test\.|_spec\./u.test(d.file);

const prior = (d: Definition, p: RetrievalConfig["priors"]): number =>
  (d.public ? p.public : 0) +
  (d.doc !== "" ? p.documented : 0) +
  (isPrivate(d) ? p.private : 0) +
  (isTest(d) ? p.test : 0);

// Reranker log-odds + priors; a helper's evidence also counts for its owners.
function finalScores(
  order: Definition[],
  raw: number[],
  owners: Map<string, Definition[]>,
  priors: RetrievalConfig["priors"],
): Map<string, number> {
  const out = new Map<string, number>();
  const bump = (k: string, v: number) =>
    out.set(k, Math.max(out.get(k) ?? -99, v));
  order.forEach((d, i) => {
    const r = raw[i] ?? 0;
    bump(key(d), r + prior(d, priors));
    for (const o of owners.get(key(d)) ?? []) bump(key(o), r + priors.public);
  });
  return out;
}

// One card per name+file: several methods of one function are one answer.
function toCards(order: Definition[], score: Map<string, number>): Card[] {
  const cards = new Map<string, Card>();
  for (const d of order) {
    const k = `${d.file}\0${d.name}`;
    const s = score.get(key(d)) ?? -99;
    const prev = cards.get(k);
    const better = prev === undefined || s > prev.score;
    cards.set(k, {
      ...(better ? d : prev),
      score: better ? s : prev.score,
      methods: (prev?.methods ?? 0) + 1,
    });
  }
  return [...cards.values()].toSorted((a, b) => b.score - a.score);
}

export function strengthOf(
  best: number,
  reranked: boolean,
  t: Thresholds,
): DefinitionAnswer["strength"] {
  if (!reranked) return "unranked";
  if (best >= t.strong) return "strong";
  return best >= t.likely ? "likely" : "none";
}

// The first line that says what it does: Julia/Python docstrings usually open with a copy of the
// signature (already on the card) and rulers; skip those.
export function firstLine(name: string, doc: string): string {
  const said = doc
    .split("\n")
    .map((l) => l.trim())
    .find(
      (l) =>
        l !== "" &&
        !/^[-=*_`#]{3,}/u.test(l) &&
        !l.startsWith(`${name}(`) &&
        !l.startsWith(`${name} `) &&
        !/^(function|struct|macro|def|fn|export)\b/u.test(l),
    );
  return (said ?? "").slice(0, 160);
}

export function renderCards(a: DefinitionAnswer): string {
  return a.cards
    .map((c, i) => {
      const tags = [
        c.lang,
        c.kind.replace(/_definition$/u, ""),
        c.public ? "public" : "",
        c.methods > 1 ? `${c.methods} methods` : "",
      ]
        .filter((tag) => tag !== "")
        .join(", ");
      const doc = firstLine(c.name, c.doc);
      return [
        `${i + 1}. ${c.name}  (${tags})  ${c.file}:${c.start}`,
        `   ${c.signature.slice(0, 160)}`,
        ...(doc !== "" ? [`   ${doc}`] : []),
      ].join("\n");
    })
    .join("\n");
}
