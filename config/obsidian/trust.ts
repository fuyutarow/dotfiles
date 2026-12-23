import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { $ } from "bun";
import { cli } from "cleye";
import { access, rm } from "node:fs/promises";
import { join } from "node:path";
import { jsonOf, jsonText, z } from "@dotfiles/hooks/zod.ts";

// Turn Obsidian's "Restricted mode" OFF for every registered vault, so the plugins apply.ts
// installs actually load. Run via `mise run mac:obsidian:trust`. Consumer: human, verdict lines.
// Authorized explicitly by the owner (2026-10-01): plugins are pinned by sha256 in plugins.json.
//
// WHERE THE SWITCH LIVES. Not in the vault: Obsidian keeps it in the app's localStorage as
// `enable-plugin-<vault id>` = "true" (read from the shipped app.asar: isEnabled() is exactly
// that comparison). localStorage is Chromium leveldb, which nothing outside the app should write.
// So this asks the app to write it: relaunch Obsidian with --remote-debugging-port=0 (Chromium
// picks a free port and records it in DevToolsActivePort), set the keys through the DevTools
// protocol, read them back, then quit and relaunch WITHOUT the port — the debug port is never
// left open past this script.
//
// RESTARTS OBSIDIAN. Obsidian saves notes as you type, so a graceful quit loses nothing.
//
// Exit: 0 keys set and read back / 2 FATAL (Obsidian did not quit, start, or confirm the write).

const SUPPORT = join(
  process.env["HOME"] ?? "",
  "Library/Application Support/obsidian",
);
const REGISTRY = join(SUPPORT, "obsidian.json");
const PORT_FILE = join(SUPPORT, "DevToolsActivePort");
const WAIT_MS = 20_000;
const COMMIT_MS = 8_000;
const LEVELDB = join(SUPPORT, "Local Storage/leveldb");

// Every value from outside (the vault registry, DevTools JSON) is parsed, never asserted.
const RegistrySchema = z.object({ vaults: z.record(z.string(), z.unknown()) });
const PageSchema = z.object({
  type: z.string(),
  url: z.string(),
  webSocketDebuggerUrl: z.string(),
});
const EvaluateReplySchema = z.object({
  result: z.object({ result: z.object({ value: z.unknown() }) }),
});
const EvaluateValueSchema = z.object({
  fresh: z.array(z.string()),
  back: z.record(z.string(), z.unknown()),
});

/** Obsidian did not reach the state a step waited for within WAIT_MS. */
class ObsidianTimedOut extends TaggedError("ObsidianTimedOut")<{
  what: string;
  message: string;
}> {}
/** Obsidian refused the osascript quit request. */
class ObsidianQuitRefused extends TaggedError("ObsidianQuitRefused")<{
  message: string;
}> {}
/** The DevTools protocol could not be reached or gave no result. */
class DevToolsFailed extends TaggedError("DevToolsFailed")<{
  message: string;
}> {}
/** Obsidian's Restricted mode is not confirmed off for every registered vault. */
class RestrictedModeNotOff extends TaggedError("RestrictedModeNotOff")<{
  message: string;
}> {}
/** The command line has an argument this script does not take. */
class ArgumentRejected extends TaggedError("ArgumentRejected")<{
  message: string;
}> {}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function vaultIds(): Promise<string[]> {
  if (!(await exists(REGISTRY))) return [];
  const reg = jsonOf(RegistrySchema).safeParse(await Bun.file(REGISTRY).text());
  if (!reg.success) return [];
  return Object.keys(reg.data.vaults).filter((id) => /^[0-9a-f]+$/u.test(id));
}

// Fresh leveldb writes land uncompressed in the *.log journal; a key absent from every file
// did not persist.
async function notOnDisk(keys: string[]): Promise<string[]> {
  const files: string[] = [];
  for await (const file of new Bun.Glob("*.{log,ldb}").scan(LEVELDB))
    files.push(file);
  const blobs = await Promise.all(
    files.map(async (f) =>
      Buffer.from(await Bun.file(join(LEVELDB, f)).bytes()),
    ),
  );
  return keys.filter((k) => !blobs.some((b) => b.includes(Buffer.from(k))));
}

async function running(): Promise<boolean> {
  return (await $`pgrep -x Obsidian`.quiet().nothrow()).exitCode === 0;
}

// Poll until `ok()` yields non-null; FATAL naming `what` after WAIT_MS.
async function waitFor<T>(
  what: string,
  ok: () => Promise<T | null>,
): Promise<Result<T, ObsidianTimedOut>> {
  const deadline = performance.now() + WAIT_MS;
  while (performance.now() < deadline) {
    const v = await ok();
    if (v !== null) return Result.ok(v);
    await Bun.sleep(250);
  }
  return Result.err(
    new ObsidianTimedOut({
      what,
      message: `timed out after ${WAIT_MS} ms waiting for ${what}`,
    }),
  );
}

async function quit(): Promise<
  Result<void, ObsidianQuitRefused | ObsidianTimedOut>
> {
  if (!(await running())) return Result.ok(undefined);
  const command = await Promise.try(() =>
    $`osascript -e 'quit app "Obsidian"'`.quiet(),
  ).then(
    () => Result.ok(undefined),
    (error: unknown): Result<void, ObsidianQuitRefused> =>
      Result.err(new ObsidianQuitRefused({ message: errorMessage(error) })),
  );
  if (command.isErr()) return Result.err(command.error);
  const stopped = await waitFor("Obsidian to quit", async () =>
    (await running()) ? null : true,
  );
  if (stopped.isErr()) return Result.err(stopped.error);
  return Result.ok();
}

async function pageSocket(): Promise<Result<string, ObsidianTimedOut>> {
  const port = await waitFor("DevToolsActivePort", async () => {
    if (!(await exists(PORT_FILE))) return null;
    const first = (await Bun.file(PORT_FILE).text()).split("\n")[0];
    return first === undefined || first === "" ? null : first;
  });
  if (port.isErr()) return Result.err(port.error);
  return waitFor("an Obsidian window", async () => {
    const res = await fetch(`http://127.0.0.1:${port.value}/json/list`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    if (res === null || !res.ok) return null;
    const pages = jsonOf(z.array(z.unknown())).safeParse(await res.text());
    if (!pages.success) return null;
    // Each entry on its own: one target of another shape must not hide the Obsidian page.
    const page = pages.data
      .map((p) => PageSchema.safeParse(p))
      .flatMap((r) => (r.success ? [r.data] : []))
      .find((p) => p.type === "page" && p.url.startsWith("app://obsidian.md"));
    return page?.webSocketDebuggerUrl ?? null;
  });
}

// One Runtime.evaluate over the DevTools protocol; returns the expression's JSON value.
async function evaluate(
  ws: string,
  expression: string,
): Promise<Result<unknown, DevToolsFailed>> {
  const sock = new WebSocket(ws);
  const opened = await new Promise<Result<void, DevToolsFailed>>((resolve) => {
    sock.addEventListener(
      "open",
      () => {
        resolve(Result.ok());
      },
      { once: true },
    );
    sock.addEventListener(
      "error",
      () => {
        resolve(
          Result.err(
            new DevToolsFailed({
              message: "DevTools websocket connection failed",
            }),
          ),
        );
      },
      { once: true },
    );
  });
  if (opened.isErr()) return opened;
  const reply = new Promise<unknown>((ok) => {
    sock.addEventListener(
      "message",
      (m) => {
        const frame = jsonText.safeParse(String(m.data));
        ok(frame.success ? frame.data : null);
      },
      { once: true },
    );
  });
  sock.send(
    JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression, returnByValue: true },
    }),
  );
  // The timer is cleared once a reply arrives, so it cannot keep the process alive.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((done) => {
    timer = setTimeout(() => {
      done(null);
    }, WAIT_MS);
  });
  const msg = await Promise.race([reply, timeout]);
  clearTimeout(timer);
  sock.close();
  const parsed = EvaluateReplySchema.safeParse(msg);
  if (!parsed.success) {
    return Result.err(
      new DevToolsFailed({
        message: `DevTools gave no result: ${JSON.stringify(msg)}`,
      }),
    );
  }
  return Result.ok(parsed.data.result.result.value);
}

type MainError =
  | ArgumentRejected
  | RestrictedModeNotOff
  | ObsidianQuitRefused
  | ObsidianTimedOut
  | DevToolsFailed;

async function main(): Promise<Result<void, MainError>> {
  const parsed = cli(
    {
      name: "trust.ts",
      strictFlags: true,
      parameters: [],
      help: {
        description:
          "Turn Obsidian's Restricted mode off for every registered vault (restarts Obsidian).",
      },
    },
    undefined,
    Bun.argv.slice(2),
  );
  if (parsed._.length > 0)
    return Result.err(
      new ArgumentRejected({
        message: `unexpected argument: ${parsed._.join(" ")}`,
      }),
    );

  const ids = await vaultIds();
  if (ids.length === 0) {
    process.stdout.write(`skip: no Obsidian vault registry at ${REGISTRY}\n`);
    return Result.ok(undefined);
  }

  const quitBefore = await quit();
  if (quitBefore.isErr()) return Result.err(quitBefore.error);
  await rm(PORT_FILE, { force: true });
  await $`open -a Obsidian --args --remote-debugging-port=0`.quiet();
  const ws = await pageSocket();
  if (ws.isErr()) return Result.err(ws.error);

  const keys = JSON.stringify(ids.map((id) => `enable-plugin-${id}`));
  const result = await evaluate(
    ws.value,
    `(() => { const ks = ${keys};
      const fresh = ks.filter(k => localStorage.getItem(k) !== "true");
      ks.forEach(k => localStorage.setItem(k, "true"));
      return { fresh, back: Object.fromEntries(ks.map(k => [k, localStorage.getItem(k)])) }; })()`,
  );
  if (result.isErr()) return Result.err(result.error);
  const evaluated = EvaluateValueSchema.safeParse(result.value);
  if (!evaluated.success)
    return Result.err(
      new RestrictedModeNotOff({
        message: `unexpected read-back: ${JSON.stringify(result.value)}`,
      }),
    );

  // Chromium commits localStorage to leveldb on a delay; quitting at once lost the last key
  // (measured 2026-10-01). Wait out the commit, then prove each key reached disk.
  await Bun.sleep(COMMIT_MS);
  const quitAfter = await quit();
  if (quitAfter.isErr()) return Result.err(quitAfter.error);
  await rm(PORT_FILE, { force: true });
  // Only keys this run changed are checked on disk: a key already "true" causes no new journal
  // write, and its older record may sit Snappy-compressed in an *.ldb where a byte search misses it.
  const unsaved = await notOnDisk(evaluated.data.fresh);
  await $`open -a Obsidian`.quiet();
  if (unsaved.length > 0)
    return Result.err(
      new RestrictedModeNotOff({
        message: `not persisted to leveldb: ${unsaved.join(", ")}`,
      }),
    );

  const entries = Object.entries(evaluated.data.back);
  for (const [k, v] of entries) {
    process.stdout.write(
      `${v === "true" ? "OK  " : "FAIL"} ${k} = ${String(v)}\n`,
    );
  }
  const bad = entries.filter(([, v]) => v !== "true").length;
  if (bad > 0)
    return Result.err(
      new RestrictedModeNotOff({
        message: `${bad} key(s) did not read back as "true"`,
      }),
    );
  process.stdout.write(
    "✅ Restricted mode is off for every registered vault; Obsidian relaunched normally.\n",
  );
  return Result.ok(undefined);
}

const outcome = await Promise.try(main).then(
  (result) => result,
  (error: unknown): Result<void, RestrictedModeNotOff> =>
    Result.err(new RestrictedModeNotOff({ message: errorMessage(error) })),
);
if (outcome.isErr()) {
  process.stderr.write(`FATAL: ${outcome.error.message}\n`);
  process.exitCode = 2;
}
