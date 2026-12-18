// What a certified watermark lets `rr index` assume about ccc's memo (see IncrementalBasis in
// index-plan.ts). ccc 0.2.42 / cocoindex 1.0.25 reuse a file's embeddings when its memo entry hits:
//   memo key   = process_file identity + file path + table target   (a new or renamed path misses)
//   file state = mtime unchanged, or mtime changed with equal content hash
//   logic      = AST of process_file and the coco.fn it calls       (a ccc upgrade can miss all)
//   context    = EMBEDDER (detect_change=True): pickled model name, device, trust_remote_code
// The walk (include/exclude/max_file_size/.gitignore) decides which files exist at all, so a
// change there adds files that git cannot show as changed. A walk-rule change therefore charges
// the included files that the chunk table does not hold yet: every other file is a memo hit.
// An embedder change misses every memo entry, so it is a full rebuild.
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "@dotfiles/shared/src/zod.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { resolveDbDir } from "#src/ccc-db-dir.ts";
import { requireExecutable, runChildCaptured } from "#src/child.ts";
import type { IncrementalBasis } from "#src/index-plan.ts";

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

const sha256Hex = (bytes: string): string =>
  createHash("sha256").update(bytes).digest("hex");

// Recorded in the watermark by the index run that certified it. `embedder` is absent in
// watermarks certified before it was recorded; those are decided from git HEAD instead.
export const BasisRecordSchema = z.object({
  ccc: z.string().min(1),
  settings: z.string().regex(/^[0-9a-f]{64}$/u),
  embedder: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  // Paths that differed from HEAD while that index ran: the index holds their dirty content.
  dirty: z.array(z.string()),
});
export type BasisRecord = z.infer<typeof BasisRecordSchema>;

export type WatermarkState =
  | { kind: "missing" }
  | { kind: "invalid" }
  | {
      kind: "ok";
      source: "index" | "stamp";
      head: string | null;
      basis: BasisRecord | undefined;
    };

const settingsPaths = (project: string, userDir: string): [string, string] => [
  join(project, ".cocoindex_code", "settings.yml"),
  join(userDir, "global_settings.yml"),
];
const defaultUserDir = () =>
  process.env["COCOINDEX_CODE_DIR"] ?? join(homedir(), ".cocoindex_code");

// One settings file's contribution to the digest: its SHA-256, or the word "absent".
type DigestPart = Buffer | "absent";
async function digestPart(path: string): Promise<DigestPart> {
  const file = Bun.file(path);
  return (await file.exists())
    ? createHash("sha256")
        .update(new Uint8Array(await file.arrayBuffer()))
        .digest()
    : "absent";
}
function combineParts(parts: readonly DigestPart[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
}

// The two files ccc reads settings from: the project's and the user's global one. The walk
// rules and the embedder both come from them.
export async function settingsDigest(
  project: string,
  userDir = defaultUserDir(),
): Promise<string> {
  return combineParts(
    await Promise.all(
      settingsPaths(project, userDir).map((path) => digestPart(path)),
    ),
  );
}

// The `embedding` section of each settings file, as canonical JSON. "absent" stands for a missing
// file, null for a file without the section. An error when a file does not parse as YAML.
type SettingsText = { kind: "absent" } | { kind: "text"; text: string };
const WithEmbedding = z.looseObject({ embedding: z.unknown() });
function embedderJson(texts: readonly SettingsText[]): Result<string, Error> {
  const sections: unknown[] = [];
  for (const entry of texts) {
    if (entry.kind === "absent") {
      sections.push("absent");
      continue;
    }
    const parsed = Result.try({
      try: (): unknown => Bun.YAML.parse(entry.text),
      catch: asError,
    });
    if (parsed.isErr()) return Result.err(parsed.error);
    const section = WithEmbedding.safeParse(parsed.value);
    sections.push(section.success ? section.data.embedding : null);
  }
  return Result.ok(JSON.stringify(sections));
}

async function settingsTexts(
  project: string,
  userDir: string,
): Promise<SettingsText[]> {
  return Promise.all(
    settingsPaths(project, userDir).map(async (path): Promise<SettingsText> => {
      const file = Bun.file(path);
      return (await file.exists())
        ? { kind: "text", text: await file.text() }
        : { kind: "absent" };
    }),
  );
}

async function embedderNow(
  project: string,
  userDir: string,
): Promise<Result<string, Error>> {
  return embedderJson(await settingsTexts(project, userDir));
}

export async function embedderDigest(
  project: string,
  userDir = defaultUserDir(),
): Promise<Result<string, Error>> {
  const json = await embedderNow(project, userDir);
  return json.isErr() ? json : Result.ok(sha256Hex(json.value));
}

async function gitZ(
  project: string,
  args: string[],
): Promise<Result<string[], Error>> {
  const git = requireExecutable("git");
  if (git.isErr()) return Result.err(git.error);
  const child = await runChildCaptured(
    [git.value, "--no-optional-locks", "-C", project, ...args, "-z"],
    30_000,
    false,
  );
  return child.exitCode === 0
    ? Result.ok(child.stdout.split("\0").filter(Boolean))
    : Result.err(new Error(`git ${args[0]} failed: ${child.stderr.trim()}`));
}

// The text of a file as committed at `rev`; null when git cannot show it.
async function committedText(
  project: string,
  rev: string,
  path: string,
): Promise<string | null> {
  const git = requireExecutable("git");
  if (git.isErr()) return null;
  const child = await runChildCaptured(
    [git.value, "--no-optional-locks", "-C", project, "show", `${rev}:${path}`],
    30_000,
    false,
  );
  return child.exitCode === 0 ? child.stdout : null;
}

// Tracked paths whose worktree content differs from `from`, plus untracked unignored paths.
// A trailing "/" names a nested repository, whose files git cannot enumerate: ccc_plan.py bills
// everything under it.
async function changesSince(
  project: string,
  from: string,
): Promise<Result<string[], Error>> {
  const tracked = await gitZ(project, [
    "diff",
    "--name-only",
    "--no-renames",
    "--relative",
    from,
  ]);
  if (tracked.isErr()) return Result.err(tracked.error);
  const untracked = await gitZ(project, [
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  if (untracked.isErr()) return Result.err(untracked.error);
  return Result.ok([...new Set([...tracked.value, ...untracked.value])]);
}

export async function captureBasisRecord(
  project: string,
  cccVersion: string,
): Promise<Result<BasisRecord, Error>> {
  if (cccVersion === "" || cccVersion === "unknown")
    return Result.err(new Error("ccc version unknown"));
  const dirty = await changesSince(project, "HEAD");
  if (dirty.isErr()) return Result.err(dirty.error);
  const embedder = await embedderDigest(project);
  return Result.ok({
    ccc: cccVersion,
    settings: await settingsDigest(project),
    // Absent when the settings do not parse: the next index then decides from git HEAD.
    ...(embedder.isOk() ? { embedder: embedder.value } : {}),
    dirty: dirty.value,
  });
}

// The index ran between the two captures; certify only if nothing the memo depends on moved.
export function mergeBasisRecords(
  before: Result<BasisRecord, Error>,
  after: Result<BasisRecord, Error>,
): BasisRecord | undefined {
  if (before.isErr() || after.isErr()) return undefined;
  if (
    before.value.ccc !== after.value.ccc ||
    before.value.settings !== after.value.settings ||
    before.value.embedder !== after.value.embedder
  )
    return undefined;
  return {
    ...after.value,
    dirty: [
      ...new Set([...before.value.dirty, ...after.value.dirty]),
    ].toSorted(),
  };
}

// ccc keeps memo entries in cocoindex.db and chunks in target_sqlite.db; without both, ccc
// re-embeds everything whatever the watermark says.
async function memoStorePresent(project: string): Promise<boolean> {
  const dir = await resolveDbDir(project);
  if (dir.isErr()) return false;
  const memo = await Result.tryPromise({
    try: () => readdir(join(dir.value, "cocoindex.db")),
    catch: asError,
  });
  const chunks = await Result.tryPromise({
    try: () => stat(join(dir.value, "target_sqlite.db")),
    catch: asError,
  });
  return memo.isOk() && memo.value.length > 0 && chunks.isOk();
}

// Paths that ccc's chunk table holds, i.e. the files whose memo entry ccc has already filled.
// ccc stores each chunk with its file_path (ccc indexer.py, table code_chunks_vec).
const FILE_PATH_FIRST = /USING\s+vec0\s*\((?:[^+]*?,)?\s*\+file_path\b/iu;
async function chunkTablePaths(
  project: string,
): Promise<Result<string[], Error>> {
  const dir = await resolveDbDir(project);
  if (dir.isErr()) return Result.err(dir.error);
  const db = Result.try({
    try: () =>
      new Database(join(dir.value, "target_sqlite.db"), { readonly: true }),
    catch: asError,
  });
  if (db.isErr()) return Result.err(db.error);
  // code_chunks_vec is a sqlite-vec vec0 virtual table, which bun:sqlite cannot open without the
  // extension ("no such module: vec0", measured on research-record-v3 2026-12-18). vec0 keeps its
  // `+` columns in the plain shadow table code_chunks_vec_auxiliary as value00, value01, … in
  // declaration order, so value00 is file_path only if file_path is the first `+` column.
  const rows = Result.try({
    try: () => {
      const declared = z
        .object({ sql: z.string() })
        .safeParse(
          db.value
            .query(
              "SELECT sql FROM sqlite_master WHERE name = 'code_chunks_vec'",
            )
            .get(),
        );
      if (!declared.success || !FILE_PATH_FIRST.test(declared.data.sql))
        return Result.err(
          new Error(
            "code_chunks_vec does not declare +file_path as its first auxiliary column",
          ),
        );
      return Result.ok(
        db.value
          .query(
            "SELECT DISTINCT value00 AS file_path FROM code_chunks_vec_auxiliary",
          )
          .all(),
      );
    },
    catch: asError,
  }).andThen((inner) => inner);
  db.value.close();
  if (rows.isErr()) return Result.err(rows.error);
  const parsed = z
    .array(z.object({ file_path: z.string() }))
    .safeParse(rows.value);
  return parsed.success
    ? Result.ok(parsed.data.map((row) => row.file_path))
    : Result.err(new Error(`chunk table rows: ${parsed.error.message}`));
}

const full = (reason: string): IncrementalBasis => ({ mode: "full", reason });
const isGitignore = (path: string) =>
  path === ".gitignore" || path.endsWith("/.gitignore");

// settings.yml is often untracked, so git cannot show what a legacy watermark hashed. The usual
// change is appending exclude entries (2026-12-18: two over-limit files in research-record-v3).
// Candidates are the current file with up to MAX_ADDED_EXCLUDES exclude-list lines removed; a
// candidate whose hash equals the recorded digest IS the old file, so nothing is assumed.
const MAX_ADDED_EXCLUDES = 3;
export function withoutAddedExcludes(text: string): string[] {
  const lines = text.split("\n");
  const header = lines.findIndex(
    (line) => line.trimEnd() === "exclude_patterns:",
  );
  if (header === -1) return [];
  const items: number[] = [];
  for (
    let i = header + 1;
    i < lines.length && /^\s*- /u.test(lines[i] ?? "");
    i++
  )
    items.push(i);
  const out: string[] = [];
  const pick = (from: number, dropped: number[]) => {
    if (dropped.length > 0)
      out.push(lines.filter((_, i) => !dropped.includes(i)).join("\n"));
    if (dropped.length === MAX_ADDED_EXCLUDES) return;
    for (let k = from; k < items.length; k++)
      pick(k + 1, [...dropped, items[k] ?? -1]);
  };
  pick(0, []);
  return out;
}

type SettingsVerdict =
  | { kind: "unchanged" }
  | { kind: "walk" }
  | { kind: "full"; reason: string };

const EMBEDDER_CHANGED =
  "ccc embedder settings changed (the embedding section of settings.yml or global_settings.yml): every memo entry misses";
const LEGACY_UNDECIDED =
  "ccc settings changed and the watermark predates the recorded embedder: walk rules and embedder cannot be told apart";

// The watermark's settings digest covers the walk rules and the embedder. A digest mismatch is
// split into: embedder changed (full rebuild), or only walk rules changed (charge what they reveal).
async function settingsVerdict(
  project: string,
  head: string,
  recorded: BasisRecord,
): Promise<SettingsVerdict> {
  const userDir = defaultUserDir();
  if (recorded.settings === (await settingsDigest(project, userDir)))
    return { kind: "unchanged" };
  if (recorded.embedder !== undefined) {
    const now = await embedderDigest(project, userDir);
    if (now.isErr())
      return {
        kind: "full",
        reason: `ccc settings changed and cannot be parsed to tell the embedder apart: ${now.error.message}`,
      };
    return now.value === recorded.embedder
      ? { kind: "walk" }
      : { kind: "full", reason: EMBEDDER_CHANGED };
  }
  // Legacy watermark: recover the project file the watermark hashed, then compare its embedder
  // with now. A candidate counts only if it reproduces the recorded digest exactly.
  const [projectPath, globalPath] = settingsPaths(project, userDir);
  const globalPart = await digestPart(globalPath);
  const matches = (text: string) =>
    combineParts([createHash("sha256").update(text).digest(), globalPart]) ===
    recorded.settings;
  const committed = await committedText(
    project,
    head,
    ".cocoindex_code/settings.yml",
  );
  const projectFile = Bun.file(projectPath);
  const current = (await projectFile.exists())
    ? await projectFile.text()
    : null;
  const recovered = [
    ...(committed === null ? [] : [committed]),
    ...(current === null ? [] : withoutAddedExcludes(current)),
  ];
  const headProject = recovered.find((text) => matches(text)) ?? null;
  if (headProject === null) return { kind: "full", reason: LEGACY_UNDECIDED };
  const globalText: SettingsText =
    globalPart === "absent"
      ? { kind: "absent" }
      : { kind: "text", text: await Bun.file(globalPath).text() };
  const atHead = embedderJson([
    { kind: "text", text: headProject },
    globalText,
  ]);
  const now = await embedderNow(project, userDir);
  if (atHead.isErr() || now.isErr())
    return { kind: "full", reason: LEGACY_UNDECIDED };
  return atHead.value === now.value
    ? { kind: "walk" }
    : { kind: "full", reason: EMBEDDER_CHANGED };
}

export async function incrementalBasis(
  project: string,
  watermark: WatermarkState,
): Promise<IncrementalBasis> {
  if (watermark.kind === "missing")
    return full("no index watermark: first index of this root");
  if (watermark.kind === "invalid")
    return full("index watermark is unreadable or corrupt");
  if (watermark.source === "stamp")
    return full("legacy stamp watermark certifies no index run");
  const { head, basis: recorded } = watermark;
  if (head === null)
    return full("watermark recorded no git HEAD to diff against");
  if (recorded === undefined)
    return full(
      "watermark predates the recorded memo basis (ccc version, settings digest, dirty paths)",
    );
  if (!(await memoStorePresent(project)))
    return full("ccc memo store or chunk table is missing under the DB dir");
  const settings = await settingsVerdict(project, head, recorded);
  if (settings.kind === "full") return full(settings.reason);
  const changes = await changesSince(project, head);
  if (changes.isErr())
    return full(
      `cannot diff the worktree against the watermark HEAD: ${changes.error.message}`,
    );
  const changed = [...new Set([...changes.value, ...recorded.dirty])];
  const walkChanged =
    settings.kind === "walk" || changed.some((path) => isGitignore(path));
  if (!walkChanged)
    return {
      mode: "incremental",
      since: head.slice(0, 12),
      recordedCcc: recorded.ccc,
      changed,
    };
  // A walk-rule change makes files visible that git cannot show as changed. The planner charges
  // each included file that the chunk table does not hold; the rest are memo hits.
  const stored = await chunkTablePaths(project);
  if (stored.isErr())
    return full(
      `cannot read the ccc chunk table to find the files a walk-rule change made visible: ${stored.error.message}`,
    );
  return {
    mode: "incremental",
    since: head.slice(0, 12),
    recordedCcc: recorded.ccc,
    changed,
    stored: stored.value,
  };
}
