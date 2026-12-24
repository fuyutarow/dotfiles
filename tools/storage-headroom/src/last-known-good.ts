// Last-known-good storage-headroom.toml: the policy the gate judges with is the last version that
// passed validation. 2026-12-09 01:28-01:34 JST an invalid edit to the declaration made the gate
// refuse every tool call in every session, because the working checkout was read on every call.
//
// The snapshot is the TOML text itself, in one file beside the gate's statfs cache. Keeping the
// text (not a parsed config) means the reader re-validates it with the very rules that admitted it,
// so a damaged or hand-edited snapshot is rejected by the validator instead of being trusted.
// This module only stores and returns text; deciding whether that text is still valid is the
// caller's job (decision.ts owns validation).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

export type Snapshot = {
  /** Config path the text was read from. */
  path: string;
  /** When the text was first seen valid, epoch milliseconds. */
  savedAtMs: number;
  /** The exact declaration text that passed validation. */
  toml: string;
};

const SnapshotFile = z.object({
  schema: z.literal(1),
  path: z.string(),
  saved_at_ms: z.number(),
  toml: z.string().min(1),
});

/** The gate's existing state dir: the statfs and reclaim-plan caches live here too. */
export function stateDir(): string {
  return join(homedir(), ".cache", "claude-hooks", "storage-headroom");
}

/** One file per declaration path, so a fixture config never shadows the live one. */
export function snapshotFile(
  configPath: string,
  dir: string = stateDir(),
): string {
  const key = createHash("sha1").update(configPath).digest("hex");
  return join(dir, `${key}.last-good.json`);
}

/** The stored snapshot for `configPath`, or undefined when absent, unreadable or not this envelope. */
export async function readSnapshot(
  configPath: string,
  dir: string = stateDir(),
): Promise<Snapshot | undefined> {
  const file = snapshotFile(configPath, dir);
  const text = await Result.tryPromise({
    try: () => readFile(file, "utf8"),
    catch: fileFailure(file),
  });
  // Unusable goes the same way as absent: with no snapshot the gate refuses, and the store writes a new one.
  if (text.isErr()) return undefined;
  const parsed = jsonOf(SnapshotFile).safeParse(text.value);
  if (!parsed.success || parsed.data.path !== configPath) return undefined;
  return {
    path: parsed.data.path,
    savedAtMs: parsed.data.saved_at_ms,
    toml: parsed.data.toml,
  };
}

/**
 * Record `toml` as the last version that passed validation. Written to a sibling temp file and
 * renamed, so a concurrent reader (every session runs this gate) never sees half a file. An
 * unchanged declaration is not rewritten, which keeps `savedAtMs` at the first time it validated.
 * Best effort: a failed write never changes the verdict.
 */
export async function storeSnapshot(
  configPath: string,
  toml: string,
  nowMs: number,
  dir: string = stateDir(),
): Promise<void> {
  if ((await readSnapshot(configPath, dir))?.toml === toml) return;
  const file = snapshotFile(configPath, dir);
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const written = await Result.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true });
      await writeFile(
        temp,
        JSON.stringify({
          schema: 1,
          path: configPath,
          saved_at_ms: nowMs,
          toml,
        }),
      );
      await rename(temp, file);
    },
    catch: fileFailure(file),
  });
  if (written.isErr())
    await Result.tryPromise({
      try: () => rm(temp, { force: true }),
      catch: fileFailure(temp),
    });
}
