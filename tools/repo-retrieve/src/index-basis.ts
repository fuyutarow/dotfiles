// What `rr index` may assume about ccc's memo (see IncrementalBasis in index-plan.ts). ccc 0.2.42 /
// cocoindex 1.0.25 reuse a file's embeddings when the memo entry of its path and content hits,
// under the same ccc version (process_file's logic fingerprint) and EMBEDDER (pickled model name,
// device, trust_remote_code). So a certified build records what it embedded in a manifest beside
// the watermark, and the next plan charges the included files that differ from it.
import { createHash } from "node:crypto";
import { readdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { MANIFEST_BASENAME, resolveDbDir } from "#src/ccc-db-dir.ts";
import { failedAs } from "#src/failures.ts";
import {
  ListedFileSchema,
  type IncrementalBasis,
  type Walk,
} from "#src/index-plan.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";

export class EmbedderSettingsUnreadable extends TaggedError(
  "EmbedderSettingsUnreadable",
)<{
  message: string;
  cause?: unknown;
}> {}
export class ManifestWriteFailed extends TaggedError("ManifestWriteFailed")<{
  message: string;
  cause?: unknown;
}> {}

const ManifestSchema = z.object({
  startedAt: z.string(),
  endedAt: z.string(),
  embedder: z.string().regex(/^[0-9a-f]{64}$/u),
  ccc: z.string().min(1),
  files: z.array(ListedFileSchema),
});

// The `embedding` section of the two files ccc reads settings from (the project's and the user's
// global one), hashed as canonical JSON. "absent" stands for a missing file, null for a file
// without the section.
const WithEmbedding = z.looseObject({ embedding: z.unknown() });
export async function embedderDigest(
  project: string,
  userDir = process.env["COCOINDEX_CODE_DIR"] ??
    join(homedir(), ".cocoindex_code"),
): Promise<Result<string, EmbedderSettingsUnreadable>> {
  const paths = [
    join(project, ".cocoindex_code", "settings.yml"),
    join(userDir, "global_settings.yml"),
  ];
  return Result.tryPromise({
    try: async () => {
      const sections = await Promise.all(
        paths.map(async (path): Promise<unknown> => {
          const file = Bun.file(path);
          if (!(await file.exists())) return "absent";
          const parsed = WithEmbedding.safeParse(
            Bun.YAML.parse(await file.text()),
          );
          return parsed.success ? parsed.data.embedding : null;
        }),
      );
      return createHash("sha256")
        .update(JSON.stringify(sections))
        .digest("hex");
    },
    catch: failedAs(EmbedderSettingsUnreadable),
  });
}

// Called once `ccc index` has completed. A build that cannot be described (another embedder by the
// end, unknown ccc) leaves no manifest: an older one would describe a memo this build replaced.
export async function recordManifest(
  project: string,
  build: {
    startedAt: string;
    embedderBefore: Result<string, EmbedderSettingsUnreadable>;
    walk: Walk;
  },
): Promise<Result<void, ManifestWriteFailed>> {
  const dir = await resolveDbDir(project);
  if (dir.isErr()) return Result.err(failedAs(ManifestWriteFailed)(dir.error));
  const path = join(dir.value, MANIFEST_BASENAME);
  const { startedAt, embedderBefore, walk } = build;
  const after = await embedderDigest(project);
  const embedder =
    embedderBefore.isOk() &&
    after.isOk() &&
    embedderBefore.value === after.value
      ? after.value
      : null;
  return Result.tryPromise({
    try: async () => {
      if (embedder === null || walk.ccc === null || walk.ccc === "unknown") {
        if (await Bun.file(path).exists()) await Bun.file(path).delete();
        return;
      }
      const manifest: z.infer<typeof ManifestSchema> = {
        startedAt,
        endedAt: Temporal.Now.instant().toString(),
        embedder,
        ccc: walk.ccc,
        files: walk.files,
      };
      const tmp = `${path}.tmp-${process.pid}`;
      await Bun.write(tmp, `${JSON.stringify(manifest)}\n`);
      await rename(tmp, path); // same directory -> atomic on a POSIX filesystem
    },
    catch: failedAs(ManifestWriteFailed),
  });
}

// ccc keeps memo entries in cocoindex.db and chunks in target_sqlite.db; without both (`ccc
// reset`), the last build holds nothing and ccc re-embeds everything.
async function memoStorePresent(dbDir: string): Promise<boolean> {
  const present = await Result.tryPromise({
    try: async () => {
      await stat(join(dbDir, "target_sqlite.db"));
      return (await readdir(join(dbDir, "cocoindex.db"))).length > 0;
    },
    catch: fileFailure(dbDir),
  });
  // Absent or unusable, the store cannot be built on: the full build is the branch the plan shows and admits.
  return present.isOk() && present.value;
}

const full = (reason: string): IncrementalBasis => ({ mode: "full", reason });

export async function incrementalBasis(
  project: string,
): Promise<IncrementalBasis> {
  const dir = await resolveDbDir(project);
  if (dir.isErr())
    return full(`cannot resolve the ccc DB dir: ${dir.error.message}`);
  const file = Bun.file(join(dir.value, MANIFEST_BASENAME));
  if (!(await file.exists()))
    return full(
      "no manifest of a completed build: first index of this root, or the last build predates manifests (one full charge)",
    );
  const text = await Result.tryPromise({
    try: () => file.text(),
    catch: fileFailure(file.name ?? MANIFEST_BASENAME),
  });
  const manifest = text.isOk()
    ? jsonOf(ManifestSchema).safeParse(text.value)
    : null;
  if (manifest?.success !== true)
    return full("the last build's manifest is unreadable or corrupt");
  if (!(await memoStorePresent(dir.value)))
    return full("ccc memo store or chunk table is missing under the DB dir");
  const embedder = await embedderDigest(project);
  if (embedder.isErr())
    return full(
      `ccc settings cannot be parsed to tell the embedder apart: ${embedder.error.message}`,
    );
  if (embedder.value !== manifest.data.embedder)
    return full(
      "ccc embedder settings changed (the embedding section of settings.yml or global_settings.yml): every memo entry misses",
    );
  return {
    mode: "incremental",
    since: manifest.data.startedAt,
    recordedCcc: manifest.data.ccc,
    previous: manifest.data.files,
  };
}
