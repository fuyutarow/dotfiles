// Whether the memory inside this machine runs out, and which session started the programs that hold it.
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Percent of memory still available. Twice the machine stood still at 4 to 9 percent (2026-12-28 and 2026-12-30); at work it has 50 and
 * more. Not memory pressure (PSI): on WSL2 that rises with tens of gigabytes free.
 */
const AVAILABLE_PERCENT_MIN = 10;
const NAMED_BYTES_MIN = 2 ** 30;
const NAMED_MAX = 3;
const PAGE_BYTES = 4096;

const Session = jsonOf(z.object({ sessionId: z.string(), name: z.string() }));

export type Places = { proc: string; sessions: string };
const places = (): Places => ({
  proc: process.env["STORAGE_HEADROOM_PROC"] ?? "/proc",
  sessions: join(process.env["HOME"] ?? homedir(), ".claude/sessions"),
});

/** The text of a file, or "" when it is gone or not ours to read: then less is told, and nothing else changes. */
const text = async (path: string): Promise<string> =>
  (
    await Result.tryPromise({
      try: () => Bun.file(path).text(),
      catch: fileFailure(path),
    })
  ).unwrapOr("");
const names = async (folder: string): Promise<string[]> =>
  (
    await Result.tryPromise({
      try: () => readdir(folder),
      catch: fileFailure(folder),
    })
  ).unwrapOr([]);

const gib = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(1)} GiB`;

async function largest(proc: string): Promise<{ pid: string; rss: number }[]> {
  const pids = (await names(proc)).filter((name) => /^\d+$/u.test(name));
  const sized = await Promise.all(
    pids.map(async (pid) => {
      const [, pages = "0"] = (await text(join(proc, pid, "statm"))).split(" ");
      return { pid, rss: Number(pages) * PAGE_BYTES };
    }),
  );
  return sized
    .filter(({ rss }) => rss >= NAMED_BYTES_MIN)
    .toSorted((a, b) => b.rss - a.rss)
    .slice(0, NAMED_MAX);
}

/** The session that started a program: its id stays in the environment of the program when every parent is gone. */
async function startedBy(
  { proc, sessions }: Places,
  pid: string,
  asking: string | undefined,
): Promise<string> {
  const id = /(?:^|\0)(?:CLAUDE_CODE|CODEX)_SESSION_ID=([^\0]+)/u.exec(
    await text(join(proc, pid, "environ")),
  )?.[1];
  if (id === undefined) return "started by no session";
  if (id === asking)
    return "started by THIS session: stop it now unless its result is needed";
  const known = await Promise.all(
    (await names(sessions))
      .filter((name) => name.endsWith(".json"))
      .map(
        async (name) =>
          Session.safeParse(await text(join(sessions, name))).data,
      ),
  );
  const name = known.find((session) => session?.sessionId === id)?.name;
  return `started by session ${name ?? id}`;
}

/** What to tell a session while the memory runs out; undefined when there is enough, or no /proc to read. */
export async function memoryShortage(
  asking: string | undefined,
  at: Places = places(),
): Promise<string | undefined> {
  const info = await text(join(at.proc, "meminfo"));
  const bytes = (key: string): number =>
    Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "mu").exec(info)?.[1]) * 1024;
  const [total, available] = [bytes("MemTotal"), bytes("MemAvailable")];
  // Also when a number is missing: a comparison with NaN is false.
  const short = (available / total) * 100 < AVAILABLE_PERCENT_MIN;
  if (!short) return undefined;
  const holders = await Promise.all(
    (await largest(at.proc)).map(async ({ pid, rss }) => {
      const name = (await text(join(at.proc, pid, "comm"))).trim();
      return `${name} ${gib(rss)} (pid ${pid}, ${await startedBy(at, pid, asking)})`;
    }),
  );
  return (
    `memory: only ${gib(available)} of ${gib(total)} is available; when it runs out, every session stands still for hours. ` +
    `Largest: ${holders.length === 0 ? "no program above 1 GiB" : holders.join("; ")}. ` +
    "Tell the session that started the largest; stop only what you started yourself."
  );
}
