import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { fileFailure, type FileFailure } from "@dotfiles/shared/src/files.ts";

class TimestampRefused extends TaggedError("TimestampRefused")<{
  message: string;
}> {}

const sessionMetaSchema = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    session_id: z.string(),
    id: z.string(),
    cwd: z.string(),
    timestamp: z.string(),
  }),
});

const threadIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

export type CodexThread = {
  id: string;
  cwd: string;
  timestamp: number;
};

async function firstLine(path: string): Promise<string | undefined> {
  const input = createReadStream(path, "utf8");
  const lines = createInterface({ input });
  const first = await lines[Symbol.asyncIterator]().next();
  lines.close();
  input.destroy();
  return first.done === true ? undefined : first.value;
}

/** An absent rollout is no thread; an unusable one is named, so a thread is never left out in silence. */
function reportUnusable(error: FileFailure): undefined {
  if (error._tag === "FileUnusable")
    process.stderr.write(`codex-thread-copy: WARNING ${error.message}\n`);
}

async function readThread(path: string): Promise<CodexThread | undefined> {
  const first = await Result.tryPromise({
    try: () => firstLine(path),
    catch: fileFailure(path),
  });
  if (first.isErr()) {
    reportUnusable(first.error);
    return undefined;
  }
  if (first.value === undefined) return undefined;
  const parsed = jsonOf(sessionMetaSchema).safeParse(first.value);
  if (!parsed.success) return undefined;
  const { session_id, id, cwd, timestamp } = parsed.data.payload;
  if (session_id !== id || !threadIdPattern.test(session_id)) return undefined;
  const instant = Result.try({
    try: () => Temporal.Instant.from(timestamp).epochMilliseconds,
    catch: (cause: unknown) =>
      new TimestampRefused({ message: errorMessage(cause) }),
  });
  if (instant.isErr()) return undefined;
  return { id: session_id, cwd, timestamp: instant.value };
}

async function rolloutFiles(directory: string): Promise<string[]> {
  const result = await Result.tryPromise({
    try: () => readdir(directory, { withFileTypes: true }),
    catch: fileFailure(directory),
  });
  if (result.isErr()) {
    reportUnusable(result.error);
    return [];
  }
  const paths = await Promise.all(
    result.value.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return rolloutFiles(path);
      if (entry.isFile() && /^rollout-.*\.jsonl$/u.test(entry.name))
        return [path];
      return [];
    }),
  );
  return paths.flat();
}

function newerThread(
  candidate: CodexThread | undefined,
  current: CodexThread | undefined,
  cwd: string,
  anywhere: boolean,
): CodexThread | undefined {
  const matches =
    candidate !== undefined && (anywhere || candidate.cwd === cwd);
  const isNewer =
    matches &&
    (current === undefined || candidate.timestamp > current.timestamp);
  return isNewer ? candidate : current;
}

export async function newestThread(
  sessionsDirectory: string,
  cwd: string,
  anywhere = false,
): Promise<CodexThread | undefined> {
  const files = await rolloutFiles(sessionsDirectory);
  let newest: CodexThread | undefined;
  for (let offset = 0; offset < files.length; offset += 16) {
    const batch = await Promise.all(
      files.slice(offset, offset + 16).map((path) => readThread(path)),
    );
    for (const thread of batch)
      newest = newerThread(thread, newest, cwd, anywhere);
  }
  return newest;
}
