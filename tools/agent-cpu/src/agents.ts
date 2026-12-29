import { ending } from "@dotfiles/shared/src/program.ts";
import { peek } from "@dotfiles/shared/src/peek.ts";
import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { z, jsonOf } from "@dotfiles/shared/src/zod.ts";

const uuid = z.uuid();

const rowSchema = z.object({
  id: z.string().optional(),
  started_at: z.string().nullable().optional(),
  dispatcher_session: z.string().nullable(),
  lease: z
    .object({
      unit: z.string().nullable().optional(),
      pid: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});

export type Row = z.infer<typeof rowSchema>;

/** Each running run with its dispatcher session, for readers that count workers by session id. */
export function runsWithDispatcher(rows: readonly Row[]) {
  const dispatcher = new Map(
    rows.map((row) => [row.id, row.dispatcher_session]),
  );
  return runStarts(rows).map((started) => ({
    id: started.id,
    started_at: started.started_at,
    dispatcher_session: dispatcher.get(started.id) ?? null,
  }));
}

/** Each run's id and start, so a reader can tell how long it has been running. */
export function runStarts(
  rows: readonly Row[],
): { id: string; started_at: string }[] {
  return rows.flatMap((row) =>
    row.id === undefined ||
    row.started_at === null ||
    row.started_at === undefined
      ? []
      : [{ id: row.id, started_at: row.started_at }],
  );
}

export type Vendor = "claude" | "codex";

export type Proc = {
  pid: number;
  parent: number;
  ticks: number;
  /** What its ended children used, theirs included: the kernel adds it when a parent waits for a child. */
  reaped: number;
  /** When its ticks were read, in milliseconds of Options.clock. */
  readAt: number;
  start: string;
  name: string;
  args: string[];
  vendor?: Vendor;
  unit?: string;
  group: string;
  rss?: number;
};

export type Options = {
  proc: string;
  cgroup: string;
  home: string;
  hz: number;
  now: () => string;
  /** Milliseconds that pass, whatever anyone does to the time of day. */
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  agx: string;
  timeout: number;
  nvidia: string;
  nvidiaTimeout: number;
  platform?: string;
  ps?: string;
  vmstat?: string;
  sysctl?: string;
  lsof?: string;
};

export const read = (path: string) => readFile(path, "utf8");

export const optional = (path: string) => peek(read(path), "");

export function vendorOf(args: string[]): Vendor | undefined {
  // Claude Code's background sessions rewrite argv[0] to "claude bg-spare": judge its first word.
  const first = basename((args[0] ?? "").split(" ")[0] ?? "");
  const executable = /^(node|bun)$/u.test(first)
    ? basename(args[1] ?? "")
    : first;
  if (/^(claude|claude-code)(\.js)?$/u.test(executable)) return "claude";
  // Sessions the Claude Code daemon starts run the versioned binary itself
  // (~/.local/share/claude/versions/2.1.353 --session-id <id> …); its basename is the version.
  if (/\/claude\/versions\/[^/]+$/u.test((args[0] ?? "").split(" ")[0] ?? ""))
    return "claude";
  if (/^(codex|codex-cli)(\.js)?$/u.test(executable)) return "codex";
  return undefined;
}

export async function nvidia(options: Options, query: "compute" | "host") {
  return peek(
    Promise.try(async () => {
      const args =
        query === "compute"
          ? [
              "--query-compute-apps=pid,used_memory",
              "--format=csv,noheader,nounits",
            ]
          : [
              "--query-gpu=memory.used,memory.total",
              "--format=csv,noheader,nounits",
            ];
      const { stdout, code } = await ending([options.nvidia, ...args], {
        timeoutMs: options.nvidiaTimeout,
      });
      return code === 0 ? stdout : null;
    }),
    null,
  );
}

export async function rss(options: Options, proc: Proc) {
  const raw = await optional(join(options.proc, String(proc.pid), "status"));
  const match = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(raw);
  return match?.[1] === undefined ? 0 : Number(match[1]) * 1024;
}

export const claudeFile = jsonOf(z.object({ sessionId: uuid }));

export function codexResumeId(args: string[]): string | undefined {
  const offset = /^(node|bun)$/u.test(basename(args[0] ?? "")) ? 2 : 1;
  if (args[offset] !== "resume") return undefined;
  const id = args[offset + 1];
  return uuid.safeParse(id).success ? id : undefined;
}

const rolloutMeta = jsonOf(
  z.object({
    type: z.literal("session_meta"),
    payload: z.object({ id: uuid.optional(), session_id: uuid.optional() }),
  }),
);

export async function descriptorId(
  target: string,
  vendor: Vendor | undefined,
): Promise<string | undefined> {
  if (!target.endsWith(".jsonl")) return undefined;
  if (vendor === "claude") {
    const id = basename(target, ".jsonl");
    return uuid.safeParse(id).success && target.includes("/.claude/projects/")
      ? id
      : undefined;
  }
  if (!basename(target).startsWith("rollout-")) return undefined;
  const line = (await optional(target)).split("\n")[0] ?? "";
  const parsed = rolloutMeta.safeParse(line);
  if (!parsed.success) return undefined;
  return parsed.data.payload.id ?? parsed.data.payload.session_id;
}

export async function sessionId(
  proc: Proc,
  options: Options,
): Promise<string | undefined> {
  if (proc.vendor === "claude") {
    // A daemon-started session names its own id on the command line. It wins over open .jsonl
    // descriptors, which include the transcript it resumed from (a different session's id).
    const flag = proc.args.indexOf("--session-id");
    const named = uuid.safeParse(flag === -1 ? undefined : proc.args[flag + 1]);
    if (named.success) return named.data;
    const raw = await optional(
      join(options.home, ".claude", "sessions", `${proc.pid}.json`),
    );
    const parsed = claudeFile.safeParse(raw);
    if (parsed.success) return parsed.data.sessionId;
  }
  const fd = join(options.proc, String(proc.pid), "fd");
  const names = await peek(readdir(fd), []);
  const ids = new Set<string>();
  for (const name of names) {
    const target = await peek(readlink(join(fd, name)), "");
    const id = await descriptorId(target, proc.vendor);
    if (id !== undefined) ids.add(id);
  }
  if (ids.size > 0) return ids.size === 1 ? [...ids][0] : undefined;
  return proc.vendor === "codex" ? codexResumeId(proc.args) : undefined;
}

/** The running runs as agx tells them, or in a few words why it did not. */
export async function workers(
  options: Pick<Options, "agx" | "timeout">,
): Promise<{ rows: Row[] } | { rows: null; why: string }> {
  const { stdout, code, timedOut } = await ending(
    [options.agx, "worker", "ls", "--json", "--running"],
    { timeoutMs: options.timeout },
  );
  if (timedOut)
    return { rows: null, why: `no answer in ${options.timeout / 1000} s` };
  if (code === 127) return { rows: null, why: "not installed" };
  if (code !== 0) return { rows: null, why: `exit ${code}` };
  const parsed = jsonOf(
    z.union([z.array(rowSchema), z.object({ runs: z.array(rowSchema) })]),
  ).safeParse(stdout);
  if (!parsed.success) return { rows: null, why: "unknown answer" };
  return { rows: Array.isArray(parsed.data) ? parsed.data : parsed.data.runs };
}
