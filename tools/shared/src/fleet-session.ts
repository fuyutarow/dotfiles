import { dlopen, FFIType } from "bun:ffi";
import {
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { type as osType } from "node:os";
import { errorMessage, Result, TaggedError } from "#src/result.ts";
import { jsonOf, z } from "#src/zod.ts";
import { fileFailure } from "#src/files.ts";

/** The record has no file path: no runtime directory, or a session id that cannot name a file. */
export class FleetSessionPathRefused extends TaggedError(
  "FleetSessionPathRefused",
)<{ message: string }> {}

/** The record is not written: it is invalid, its prior record is unusable, the lock timed out, or the write failed. */
export class FleetSessionWriteRefused extends TaggedError(
  "FleetSessionWriteRefused",
)<{ message: string }> {}

export type FleetSessionError =
  | FleetSessionPathRefused
  | FleetSessionWriteRefused;

export const FleetSessionUnavailableSchema = z.strictObject({
  na: z.literal(true),
  why: z.string().min(1),
  // Readers branch on this, never on the words in `why`.
  kind: z.enum(["missing", "invalid"]).optional(),
});

// Whatever the session is called: the generated <repo>-agt_<id> default or a `/rename`d name.
// Requiring the generated form dropped every renamed session's record, so its Herdr tab kept
// the old name (2026-11-22). One line, no control characters: it becomes a tab title and argv.
const SessionNameSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}]+$/u);

const SessionIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);

export const FleetSessionSchema = z.strictObject({
  schema: z.literal(1),
  session_id: SessionIdSchema,
  vendor: z.enum(["claude", "codex"]),
  name: z.union([SessionNameSchema, FleetSessionUnavailableSchema]),
  model: z.union([z.string().min(1), FleetSessionUnavailableSchema]),
  effort: z.union([z.string().min(1), FleetSessionUnavailableSchema]),
  ctx: z.union([
    z.strictObject({
      tokens: z.number().int().nonnegative(),
      /** Above 100 when the session holds more than its window. */
      pct: z.number().min(0),
      window: z.number().int().positive().optional(),
    }),
    FleetSessionUnavailableSchema,
  ]),
  rate: z.union([
    z.strictObject({
      five_h_pct: z.number().min(0).max(100),
      seven_d_pct: z.number().min(0).max(100),
      resets: z.string().min(1),
    }),
    FleetSessionUnavailableSchema,
  ]),
  cwd: z.string().min(1),
  pane_id: z.string().nullable(),
  updated_at: z.iso.datetime(),
  // The session's running background shells and when each started, as the statusline scanned them.
  // Optional: Codex and records written before this field carry none.
  shells: z
    .union([
      z.strictObject({
        running: z.array(
          z.strictObject({
            id: z.string().min(1),
            started_at: z.iso.datetime(),
          }),
        ),
      }),
      FleetSessionUnavailableSchema,
    ])
    .optional(),
});

export type FleetSessionUnavailable = z.output<
  typeof FleetSessionUnavailableSchema
>;
export type FleetSession = z.output<typeof FleetSessionSchema>;
export type FleetSessionRead = FleetSession | FleetSessionUnavailable;

function sessionPath(
  sessionId: string,
  env: NodeJS.ProcessEnv,
): Result<string, FleetSessionPathRefused> {
  const runtimeDir = env["XDG_RUNTIME_DIR"];
  if (runtimeDir === undefined || runtimeDir === "")
    return Result.err(
      new FleetSessionPathRefused({ message: "XDG_RUNTIME_DIR is not set" }),
    );
  if (!SessionIdSchema.safeParse(sessionId).success)
    return Result.err(
      new FleetSessionPathRefused({ message: "invalid session_id" }),
    );
  return Result.ok(join(runtimeDir, "fleet", "sessions", `${sessionId}.json`));
}

function unavailable(
  why: string,
  kind?: "missing" | "invalid",
): FleetSessionUnavailable {
  return kind === undefined ? { na: true, why } : { na: true, why, kind };
}

/** Different spellings are equivalent only when the filesystem proves it. */
export async function fleetCwdMatches(
  left: string,
  right: string,
): Promise<boolean> {
  if (left === right) return true;
  const paths = await Promise.all(
    [left, right].map((path) =>
      Result.tryPromise({
        try: () => realpath(path),
        catch: fileFailure(path),
      }),
    ),
  );
  // A folder that cannot be resolved, absent or unusable, is never claimed to be the same one.
  const [a, b] = paths;
  return a?.isOk() === true && b?.isOk() === true && a.value === b.value;
}

/** Parse and validate one serialized fleet-session record. */
export function parseFleetSession(text: string): FleetSessionRead {
  const parsed = jsonOf(FleetSessionSchema).safeParse(text);
  return parsed.success
    ? parsed.data
    : unavailable(
        `invalid fleet session: ${parsed.error.issues[0]?.message ?? "unknown validation error"}`,
        "invalid",
      );
}

/** Read one session record; absent runtime data is reported as an explicit unknown. */
export async function readFleetSession(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FleetSessionRead> {
  const path = sessionPath(sessionId, env);
  if (path.isErr()) return unavailable(errorMessage(path.error));
  const text = await Result.tryPromise({
    try: async (): Promise<string | FleetSessionUnavailable> => {
      await using handle = await open(path.value, "r");
      const info = await handle.stat();
      if (!info.isFile())
        return unavailable(
          `fleet session ${sessionId} could not be read: not a file`,
        );
      if (info.size > 64 * 1024)
        return unavailable("invalid oversized fleet session", "invalid");
      const buffer = Buffer.alloc(info.size);
      const read = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, read.bytesRead).toString("utf8");
    },
    catch: fileFailure(path.value),
  });
  if (text.isErr()) {
    return text.error._tag === "FileAbsent"
      ? unavailable(`fleet session ${sessionId} is missing`, "missing")
      : unavailable(
          `fleet session ${sessionId} could not be read: ${text.error.message}`,
        );
  }
  if (typeof text.value !== "string") return text.value;
  const parsed = parseFleetSession(text.value);
  const session = FleetSessionSchema.safeParse(parsed);
  if (session.success && session.data.session_id !== sessionId)
    return unavailable(
      `fleet session ${sessionId} has a mismatched session_id`,
    );
  return parsed;
}

const libc = dlopen(
  osType() === "Darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
  { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } },
);

async function writeTransition(
  session: unknown,
  env: NodeJS.ProcessEnv,
  ifChanged: boolean,
): Promise<Result<FleetSession, FleetSessionError>> {
  const parsed = FleetSessionSchema.safeParse(session);
  if (!parsed.success)
    return Result.err(
      new FleetSessionWriteRefused({ message: parsed.error.message }),
    );
  const path = sessionPath(parsed.data.session_id, env);
  if (path.isErr()) return Result.err(path.error);
  const transition = await Result.tryPromise({
    try: async (): Promise<Result<FleetSession, FleetSessionWriteRefused>> => {
      await mkdir(dirname(path.value), { recursive: true, mode: 0o700 });
      const lockDir = join(dirname(dirname(path.value)), "locks");
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
      // Never unlink the lock file: all writers must lock the same inode.
      await using lock = await open(
        join(lockDir, `${parsed.data.session_id}.lock`),
        "a",
        0o600,
      );
      const deadline = Temporal.Now.instant().epochMilliseconds + 3000;
      while (libc.symbols.flock(lock.fd, 2 | 4) !== 0) {
        if (Temporal.Now.instant().epochMilliseconds >= deadline)
          return Result.err(
            new FleetSessionWriteRefused({
              message: "fleet session lock timed out",
            }),
          );
        await Bun.sleep(10);
      }
      const prior = await readFleetSession(parsed.data.session_id, env);
      const existing = FleetSessionSchema.safeParse(prior);
      const priorUnavailable = FleetSessionUnavailableSchema.safeParse(prior);
      if (
        !existing.success &&
        typeof parsed.data.name !== "string" &&
        priorUnavailable.success &&
        priorUnavailable.data.why !==
          `fleet session ${parsed.data.session_id} is missing`
      )
        return Result.err(
          new FleetSessionWriteRefused({ message: priorUnavailable.data.why }),
        );
      const next = {
        ...parsed.data,
        name:
          typeof parsed.data.name !== "string" &&
          existing.success &&
          typeof existing.data.name === "string"
            ? existing.data.name
            : parsed.data.name,
      };
      if (
        ifChanged &&
        existing.success &&
        fleetSessionContent(existing.data) === fleetSessionContent(next)
      )
        return Result.ok(existing.data);
      if (ifChanged) next.updated_at = Temporal.Now.instant().toString();
      const temp = `${path.value}.${process.pid}.${crypto.randomUUID()}.tmp`;
      const written = await Result.tryPromise({
        try: async () => {
          await writeFile(temp, `${JSON.stringify(next)}\n`, {
            mode: 0o600,
            flag: "wx",
          });
          await rename(temp, path.value);
        },
        catch: (e: unknown) =>
          new FleetSessionWriteRefused({ message: errorMessage(e) }),
      });
      if (written.isErr()) {
        await Result.tryPromise({
          try: () => unlink(temp),
          catch: fileFailure(temp),
        });
        return Result.err(written.error);
      }
      return Result.ok(next);
    },
    catch: (e: unknown) =>
      new FleetSessionWriteRefused({ message: errorMessage(e) }),
  });
  return transition.isOk() ? transition.value : Result.err(transition.error);
}

/** The `{ ok, value | error }` shape that writeFleetSession callers in other tools read. */
type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: FleetSessionError };

function outcome<T>(result: Result<T, FleetSessionError>): Outcome<T> {
  return result.isOk()
    ? { ok: true, value: result.value }
    : { ok: false, error: result.error };
}

/** Write a complete record by atomically replacing its destination. */
export async function writeFleetSession(
  session: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Outcome<void>> {
  const written = await writeTransition(session, env, false);
  return written.isOk()
    ? { ok: true, value: undefined }
    : { ok: false, error: written.error };
}

function fleetSessionContent(value: FleetSession): string {
  return JSON.stringify({ ...value, updated_at: undefined });
}

/** Preserve the file and its timestamp when observations have not changed.
 * In particular, projector reads must not retrigger the fleet PathChanged watcher.
 */
export async function writeFleetSessionIfChanged(
  session: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Outcome<FleetSession>> {
  return outcome(await writeTransition(session, env, true));
}

const CodexMeta = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    id: z.string(),
    session_id: z.string().optional(),
    cwd: z.string(),
    originator: z.enum([
      "Codex Desktop",
      "codex_cli_rs",
      "codex-tui",
      "codex_exec",
    ]),
  }),
});
const CodexSettings = z.object({
  model: z.string().min(1).nullish(),
  effort: z.string().min(1).nullish(),
  reasoning_effort: z.string().min(1).nullish(),
});
const CodexTurn = z.object({
  type: z.literal("turn_context"),
  payload: CodexSettings,
});
const CodexApplied = z.object({
  type: z.literal("event_msg"),
  payload: z.object({
    type: z.literal("thread_settings_applied"),
    thread_settings: CodexSettings,
  }),
});
const CodexTokenCount = jsonOf(
  z.object({
    type: z.literal("event_msg"),
    payload: z.object({
      type: z.literal("token_count"),
      info: z
        .object({
          last_token_usage: z.object({
            total_tokens: z.number().int().nonnegative(),
          }),
          model_context_window: z.number().int().positive(),
        })
        .nullish(),
    }),
  }),
);

function tokenCountFromLines(
  lines: string[],
): { ctx: FleetSession["ctx"] } | undefined {
  for (const line of lines.toReversed()) {
    const count = CodexTokenCount.safeParse(line);
    if (!count.success) continue;
    const usage = count.data.payload.info;
    if (usage === null || usage === undefined)
      return { ctx: unavailable("no native token count") };
    const tokens = usage.last_token_usage.total_tokens;
    const window = usage.model_context_window;
    return {
      ctx: { tokens, window, pct: (100 * tokens) / window },
    };
  }
  return undefined;
}

async function rolloutDirectory(
  directory: string,
): Promise<{ path: string; directory: boolean }[] | undefined> {
  const opened = await Result.tryPromise({
    try: () => opendir(directory),
    catch: fileFailure(directory),
  });
  if (opened.isErr()) return undefined;
  const entries: { path: string; directory: boolean }[] = [];
  let visited = 0;
  for await (const entry of opened.value) {
    if (++visited > 50000) return undefined;
    if (entry.isDirectory() || entry.isFile())
      entries.push({
        path: join(directory, entry.name),
        directory: entry.isDirectory(),
      });
  }
  return entries;
}

/** Exact ID lookup only. Exhaustion/duplicates fail closed; no date/cwd ordering. */
export async function codexRolloutPath(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id))
    return undefined;
  const root = join(
    env["CODEX_HOME"] ?? join(env["HOME"] ?? "", ".codex"),
    "sessions",
  );
  const pending = [root];
  let selected: string | undefined;
  let remaining = 50000;
  const deadline = Temporal.Now.instant().epochMilliseconds + 1000;
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) break;
    const entries = await rolloutDirectory(directory);
    if (entries === undefined) return undefined;
    remaining -= entries.length;
    if (remaining < 0 || Temporal.Now.instant().epochMilliseconds > deadline)
      return undefined;
    pending.push(
      ...entries.filter((entry) => entry.directory).map((entry) => entry.path),
    );
    const matches = entries.filter(
      (entry) =>
        !entry.directory &&
        entry.path.endsWith(`-${id}.jsonl`) &&
        entry.path.split("/").at(-1)?.startsWith("rollout-") === true,
    );
    if (matches.length > 1 || (matches.length === 1 && selected !== undefined))
      return undefined;
    selected = matches[0]?.path ?? selected;
  }
  return selected;
}

/** Read at most 128 KiB for session_meta and 256 KiB for settings.
 * session_meta establishes ID/vendor and records creation cwd. Only the caller
 * checking the complete native footer three times may supply current runtime cwd.
 * Fallback callers retain strict metadata-cwd validation by default.
 */
export async function readCodexNativeSession(
  session: FleetSession,
  env: NodeJS.ProcessEnv = process.env,
  nativePath?: string,
  cwdAuthority: "session-meta" | "verified-native-footer" = "session-meta",
): Promise<FleetSessionRead> {
  if (session.vendor !== "codex") return session;
  const path = nativePath ?? (await codexRolloutPath(session.session_id, env));
  if (path === undefined)
    return unavailable("missing or ambiguous exact Codex rollout");
  const scanned = await Result.tryPromise({
    try: async () => {
      await using handle = await open(path, "r");
      const info = await handle.stat();
      if (!info.isFile()) return unavailable("rollout is not a file");
      const head = Buffer.alloc(Math.min(info.size, 128 * 1024));
      const headRead = await handle.read(head, 0, head.length, 0);
      const firstEnd = head.indexOf(10, 0);
      if (firstEnd < 0 || firstEnd >= headRead.bytesRead)
        return unavailable("missing or truncated session_meta");
      const meta = jsonOf(CodexMeta).safeParse(
        head.subarray(0, firstEnd).toString("utf8"),
      );
      if (
        !meta.success ||
        meta.data.payload.id !== session.session_id ||
        (meta.data.payload.session_id !== undefined &&
          meta.data.payload.session_id !== session.session_id)
      )
        return unavailable("rollout ID/vendor mismatch");
      if (
        cwdAuthority === "session-meta" &&
        !(await fleetCwdMatches(meta.data.payload.cwd, session.cwd))
      )
        return unavailable("rollout creation cwd differs from requested cwd");
      const start = Math.max(0, info.size - 256 * 1024);
      const tail = Buffer.alloc(info.size - start);
      const read = await handle.read(tail, 0, tail.length, start);
      const lines = tail
        .subarray(0, read.bytesRead)
        .toString("utf8")
        .split("\n");
      if (start > 0) lines.shift();
      lines.pop(); // Only complete records; an appending writer may leave a partial last line.
      let model: string | undefined;
      let effort: string | undefined;
      for (const line of lines) {
        const turn = jsonOf(CodexTurn).safeParse(line);
        const applied = jsonOf(CodexApplied).safeParse(line);
        const settings = turn.success
          ? turn.data.payload
          : applied.data?.payload.thread_settings;
        if (settings === undefined) continue;
        model = settings.model ?? model;
        effort = settings.effort ?? settings.reasoning_effort ?? effort;
      }
      // Search backwards from the end: a large later tool response can push the
      // latest token count outside the settings tail. Ignore incomplete writes.
      let position = info.size;
      let suffix = "";
      let completeEnd = false;
      let ctx: FleetSession["ctx"] = unavailable("no native token count");
      let found = false;
      while (position > 0 && !found) {
        const length = Math.min(position, 256 * 1024);
        position -= length;
        const chunk = Buffer.alloc(length);
        const chunkRead = await handle.read(chunk, 0, length, position);
        const records = (
          chunk.subarray(0, chunkRead.bytesRead).toString("utf8") + suffix
        ).split("\n");
        if (!completeEnd) {
          records.pop();
          completeEnd = true;
        }
        suffix = records.shift() ?? "";
        if (position === 0) records.unshift(suffix);
        const observation = tokenCountFromLines(records);
        found = observation !== undefined;
        ctx = observation?.ctx ?? ctx;
      }
      return {
        ...session,
        model: model ?? unavailable("no bounded native model observation"),
        effort: effort ?? unavailable("no bounded native effort observation"),
        ctx,
        updated_at: Temporal.Now.instant().toString(),
      };
    },
    catch: fileFailure(path),
  });
  if (scanned.isErr()) return unavailable(scanned.error.message);
  return scanned.value;
}
