// bun test for tools/smart-open/ — the receiver (src/receive.ts) and the smart-open client (src/smart-open.ts),
// spawned as real processes against a throwaway socket and a fake opener that only appends to a
// log. Nothing here opens a browser: the receiver's opener is SMART_OPEN_OPENER and the client's
// this-machine opener is SMART_OPEN_LOCAL_OPENER, both pointed at the same recording script.
//
// The wire contract under test (src/receive.ts header): one JSON line in — {"url": ...} or
// {"path", "kind", "host"} — one line out: `ok`, `refused: <why>` or `busy: <why>`. Each refusal case is paired with its accepting twin so a gate
// that always refuses, or always accepts, is caught.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join, dirname } from "node:path";
import {
  ACK_MS,
  fileKey,
  SETTLE_MS,
  unlinkIfSame,
} from "@dotfiles/shared/src/sockets.ts";
import pkg from "#root/package.json" with { type: "json" };
import { tokenBucket } from "#src/bucket.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { entryExists } from "@dotfiles/shared/src/files.ts";
import { pidAlive } from "@dotfiles/shared/src/dir-lock.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

const TOOL = join(REPO_ROOT, "tools/smart-open");
const RECEIVE = join(TOOL, "src", "receive.ts");
const SMART_OPEN = join(TOOL, "src", "smart-open.ts");
// The sockets.ts helpers are sync until their own unit makes them async; awaiting through this keeps
// each call correct either way.
const settled = <T>(value: T | PromiseLike<T>): Promise<T> =>
  Promise.resolve(value);

// Each test owns what it registers (its folder, receivers, helpers): a test's cleanups run when that
// test ends, never when another test ends, so concurrent tests cannot remove each other's folders.
// Registrations outside a test body, and the tests whose table (`test.each`) runs serially, wait for
// the end of the file instead.
type Cleanup = () => void | Promise<void>;
const owner = new AsyncLocalStorage<Cleanup[]>();
const unowned: Cleanup[] = [];
function cleanupLater(c: Cleanup): void {
  (owner.getStore() ?? unowned).push(c);
}
async function runCleanups(list: Cleanup[]): Promise<void> {
  for (const c of list.splice(0).toReversed()) await c();
}
afterAll(async () => {
  await runCleanups(unowned);
});
// Wraps a test body: the cleanups it registers run when the body ends.
function owned(body: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const mine: Cleanup[] = [];
    await using _cleanups = { [Symbol.asyncDispose]: () => runCleanups(mine) };
    await owner.run(mine, body);
  };
}

// Short on purpose: a unix socket path is limited to ~104 bytes on macOS.
async function scratch(): Promise<string> {
  // tmp-ok: OpenSSH refuses a RemoteForward socket path over the ~104-byte limit, and the test
  // preload's nested TMPDIR already exceeds it; afterEach removes this dir.
  const dir = await mkdtemp("/tmp/so-");
  cleanupLater(() => {
    return rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * A recording opener: appends its last argument to <dir>/<name>.log, then (optionally) lingers for
 * `lingerSeconds` like a slow `open`. Returns [script, readLog].
 */
async function recorder(
  dir: string,
  name: string,
  lingerSeconds = 0,
  ignoreTerm = false,
): Promise<[string, (atLeast?: number) => Promise<string[]>]> {
  const script = join(dir, `${name}.sh`);
  const log = join(dir, `${name}.log`);
  // `exec`: the sleeper replaces the shell, so killing the opener kills the sleep too.
  const linger = lingerSeconds > 0 ? `exec sleep ${lingerSeconds}\n` : "";
  // The pid is written first, and `exec` keeps it: it is the pid of the process the receiver spawned.
  // `trap '' TERM` is inherited across exec: a helper that shrugs off SIGTERM, to tell SIGKILL apart.
  const trap = ignoreTerm ? "trap '' TERM\n" : "";
  await standIn(
    script,
    `#!/bin/sh\n${trap}echo $$ > "${join(dir, `${name}.pid`)}"\nprintf '%s\\n' "$1" >> "${log}"\n${linger}`,
  );
  const lines = async () =>
    (await Bun.file(log).exists())
      ? (await readFile(log, "utf8")).split("\n").filter(Boolean)
      : [];
  // The opener is its own process and may write after the answer: wait for `atLeast` lines, as long as the test runs (its cleanup
  // removes `dir`). With 0, where nothing may open, the record is read as it is.
  const read = async (atLeast = 0) => {
    let found = await lines();
    while (found.length < atLeast && (await entryExists(dir))) {
      await Bun.sleep(25);
      found = await lines();
    }
    return found;
  };
  return [script, read];
}

type Receiver = {
  sock: string;
  opened: (atLeast?: number) => Promise<string[]>;
};

async function startReceiver(
  dir: string,
  opts: {
    args?: string[];
    opener?: string;
    sockName?: string;
    env?: Record<string, string>;
  } = {},
): Promise<Receiver> {
  const sock = join(dir, opts.sockName ?? "r.sock");
  const [script, opened] = await recorder(dir, "receiver-opened");
  const proc = Bun.spawn(
    ["bun", RECEIVE, "--socket", sock, ...(opts.args ?? [])],
    {
      env: {
        ...process.env,
        ...opts.env,
        SMART_OPEN_OPENER: opts.opener ?? script,
      },
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  cleanupLater(async () => {
    proc.kill();
    await proc.exited;
  });
  const ready = await Promise.race([
    proc.stdout.getReader().read(),
    Bun.sleep(5_000),
  ]);
  expect(typeof ready === "object" && !ready.done).toBe(true);
  for (let i = 0; i < 200 && !(await entryExists(sock)); i++)
    await Bun.sleep(25);
  expect(await entryExists(sock)).toBe(true);
  return { sock, opened };
}

type Answer = { reply: string; closedByPeer: boolean };

/** One request on a fresh connection: write `payload`, resolve at the first newline or close. */
function ask(sock: string, payload: string, waitMs = 5_000): Promise<Answer> {
  return new Promise((resolve) => {
    let reply = "";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (closedByPeer: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ reply: reply.trim(), closedByPeer });
    };
    timer = setTimeout(() => {
      finish(false);
    }, waitMs);
    Bun.connect({
      unix: sock,
      socket: {
        open: (s) => {
          void s.write(payload);
        },
        data: (s, chunk) => {
          reply += chunk.toString();
          if (reply.includes("\n")) {
            finish(true);
            s.end();
          }
        },
        close: () => {
          finish(true);
        },
        error: () => {
          finish(true);
        },
      },
    }).catch(() => {
      finish(false);
    });
  });
}

const line = (url: unknown) => `${JSON.stringify({ url })}\n`;

/** Hold a connection open without sending anything; returns the closer. */
async function hold(sock: string): Promise<() => void> {
  const conn = await Bun.connect({
    unix: sock,
    socket: { data() {}, open() {}, close() {}, error() {} },
  });
  return () => {
    conn.end();
  };
}

/** A listener that accepts and never answers — a forward whose Mac side has no receiver behind it. */
async function silentListener(sock: string): Promise<void> {
  const proc = Bun.spawn(
    [
      "bun",
      "-e",
      `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  cleanupLater(async () => {
    proc.kill();
    await proc.exited;
  });
  for (let i = 0; i < 200 && !(await entryExists(sock)); i++)
    await Bun.sleep(25);
  expect(await entryExists(sock)).toBe(true);
}

type Run = { code: number; out: string; err: string };
// SSH_CONNECTION is cleared unless a test sets it: run from a herdr pane on r99, the suite would
// otherwise take every "over ssh" branch.
async function client(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<Run> {
  // An env entry set to undefined is removed from the child's environment, not passed through.
  const merged: Record<string, string> = Object.fromEntries(
    Object.entries({
      ...process.env,
      SSH_CONNECTION: undefined,
      // Progress lines only where a test asks for them (it sets 400): a loaded host would
      // otherwise print them for a trivial spawn and break the quiet-path assertions.
      SMART_OPEN_SAY_AFTER_MS: "60000",
      // On a WSL host the opener spawn asks tools/repo/wsl-interop-session.ts for a socket (probing the
      // real Windows side); a stand-in keeps every other test off it. tests/desktop-interop.test.ts
      // owns that behaviour.
      SMART_OPEN_INTEROP_HELPER: "echo /nonexistent/test_interop",
      ...env,
    }).flatMap(([k, v]): [string, string][] =>
      v === undefined ? [] : [[k, v]],
    ),
  );
  const p = Bun.spawn(["bun", SMART_OPEN, ...args], {
    env: merged,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(20_000),
    killSignal: "SIGKILL",
  });
  const [code, out, err] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return {
    code,
    out,
    err,
  };
}

describe("version", () => {
  test.concurrent(
    "--version prints the version of this package's package.json",
    owned(async () => {
      const r = await client(["--version"], {});
      expect(r.code).toBe(0);
      expect(r.out.trim()).toBe(`smart-open ${pkg.version}`);
      expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/u);
    }),
  );
});

describe("receiver wire protocol", () => {
  test.concurrent(
    "accepts http and https (scheme is case-insensitive) and hands the URL to the opener",
    owned(async () => {
      const rx = await startReceiver(await scratch());
      for (const url of [
        "http://probe.invalid/a",
        "https://probe.invalid/b?q=1#f",
        "HTTPS://probe.invalid/c",
      ]) {
        expect((await ask(rx.sock, line(url))).reply).toBe("ok");
      }
      expect(await rx.opened(3)).toStrictEqual([
        "http://probe.invalid/a",
        "https://probe.invalid/b?q=1#f",
        "HTTPS://probe.invalid/c",
      ]);
    }),
  );

  test.each([
    ["file scheme", line("file:///etc/passwd")],
    ["app-launch scheme", line("x-apple.systempreferences:")],
    ["javascript scheme", line("javascript:alert(1)")],
    ["whitespace inside the url", line("https://a b")],
    ["escaped newline inside the url", line("https://a\nb")],
    ["url is not a string", line(42)],
    ["no url key", `${JSON.stringify({ href: "https://a" })}\n`],
    ["not json", "hello\n"],
    ["empty line", "\n"],
  ])("refuses %s and never runs the opener", async (_name, payload) => {
    const rx = await startReceiver(await scratch());
    expect((await ask(rx.sock, payload)).reply).toBe(
      "refused: only http(s) URLs",
    );
    expect(await rx.opened()).toStrictEqual([]);
  });

  test.concurrent(
    "refuses an over-long line, with or without a newline, and closes",
    owned(async () => {
      const rx = await startReceiver(await scratch());
      const noNewline = await ask(rx.sock, "a".repeat(5_000));
      expect(noNewline).toStrictEqual({
        reply: "refused: too long",
        closedByPeer: true,
      });
      const withNewline = await ask(
        rx.sock,
        line(`https://probe.invalid/${"a".repeat(5_000)}`),
      );
      expect(withNewline.reply).toBe("refused: too long");
      expect(await rx.opened()).toStrictEqual([]);
    }),
  );

  test.concurrent(
    "answers only the first line of a pipelined write",
    owned(async () => {
      const rx = await startReceiver(await scratch());
      const a = await ask(
        rx.sock,
        line("https://probe.invalid/one") + line("https://probe.invalid/two"),
      );
      expect(a.reply).toBe("ok");
      await Bun.sleep(150);
      expect(await rx.opened(1)).toStrictEqual(["https://probe.invalid/one"]);
    }),
  );

  test.concurrent(
    "a failing opener is reported as a refusal, and the receiver keeps serving",
    owned(async () => {
      const rx = await startReceiver(await scratch(), { opener: "false" });
      expect((await ask(rx.sock, line("https://probe.invalid/x"))).reply).toBe(
        "refused: opener exited 1",
      );
      expect((await ask(rx.sock, line("https://probe.invalid/y"))).reply).toBe(
        "refused: opener exited 1",
      );
    }),
  );
});

describe("socket defaults", () => {
  test(
    "smart-open looks for /tmp/smart-open-<user>--<alias>.sock unless SMART_OPEN_SOCKET says otherwise",
    owned(async () => {
      const empty = await scratch();
      const base = {
        SMART_OPEN_SOCKET: undefined,
        SMART_OPEN_SOCKET_DIR: empty,
      };
      const r = await client(["--dry-run", "https://probe.invalid/"], base);
      expect(r.out).toContain(
        join(empty, `smart-open-${userInfo().username}--<alias>.sock`),
      );
      const o = await client(["--dry-run", "https://probe.invalid/"], {
        SMART_OPEN_SOCKET: "/tmp/elsewhere.sock",
      });
      expect(o.out).toContain("/tmp/elsewhere.sock");
      expect(o.out).not.toContain("smart-open-");
    }),
  );

  test(
    "the receiver listens on $HOME/.cache/smart-open/receiver.sock by default",
    owned(async () => {
      const home = await scratch();
      const p = Bun.spawn(["bun", RECEIVE, "--help"], {
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(20_000),
        killSignal: "SIGKILL",
      });
      const [out] = await Promise.all([
        new Response(p.stdout).text(),
        p.exited,
      ]);
      expect(out).toContain(join(home, ".cache/smart-open/receiver.sock"));
      expect(home).not.toBe(homedir());
    }),
  );
});

describe("client routing", () => {
  test(
    "a URL goes to the client when its receiver answers ok, and not to this machine",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/routed"], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        "opened on the client: https://probe.invalid/routed",
      );
      expect(await rx.opened(1)).toStrictEqual([
        "https://probe.invalid/routed",
      ]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "--here never touches the client",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["--here", "https://probe.invalid/here"], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(await rx.opened()).toStrictEqual([]);
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/here",
      ]);
    }),
  );

  test(
    "with no socket at all the URL opens here, quietly",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/alone"], {
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/alone",
      ]);
      expect(r.out + r.err).toBe("");
    }),
  );

  test(
    "a scheme the receiver refuses falls through to this machine",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["mailto:probe@invalid"], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(r.err).toContain(
        "the client receiver refused mailto:probe@invalid",
      );
      expect(await rx.opened()).toStrictEqual([]);
      expect(await localOpened(1)).toStrictEqual(["mailto:probe@invalid"]);
    }),
  );

  test(
    "a dead bind left by a dropped connection is removed and the URL opens here",
    owned(async () => {
      const dir = await scratch();
      const sock = join(dir, "dead.sock");
      const holder = Bun.spawn(
        [
          "bun",
          "-e",
          `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      cleanupLater(async () => {
        holder.kill();
        await holder.exited;
      });
      for (let i = 0; i < 200 && !(await entryExists(sock)); i++)
        await Bun.sleep(25);
      holder.kill("SIGKILL"); // leaves the socket file behind, nobody listening
      await holder.exited;
      expect(await entryExists(sock)).toBe(true);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/stale"], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/stale",
      ]);
      expect(await entryExists(sock)).toBe(false);
      // The anomaly is said out loud: this used to fall through with no trace at all.
      expect(r.err).toContain("had no listener");
      expect(r.err).toContain("removed it");
      // Removing a leftover socket and opening here is the right outcome: information, not an error
      // (2026-12-09: the owner read "ERROR smart-open: … had no listener" on a successful oo).
      expect(r.err).not.toContain("ERROR");
    }),
  );

  test(
    "with no socket at all a path opens here, resolved to absolute, quietly",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const file = join(dir, "doc.txt");
      await writeFile(file, "x");
      const r = await client([file], {
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(0);
      expect(await localOpened(1)).toStrictEqual([file]);
      expect(r.out + r.err).toBe("");
    }),
  );

  test(
    "a path that does not exist is an error, and nothing opens",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([join(dir, "missing")], {
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("no such file or directory");
      expect(await localOpened()).toStrictEqual([]);
    }),
  );
});

// ---- Paths over a live forward: the file stays on the remote, so the client opens it as a VS Code
// Remote-SSH window on the host the request names — and only a host whose resolved ssh config
// forwards smart-open to this very receiver (--ssh-config points `ssh -G` at a fixture).

/**
 * A receiver whose `ssh -G` vouches for `probe-host` (it forwards to this receiver's socket, and
 * probe-host-code reaches the same box without that forward). Also: `elsewhere` forwards to another
 * socket; `nocode` has no -code alias; `leaky`'s -code alias carries the forward too.
 */
async function pathReceiver(
  dir: string,
  args: string[] = [],
  sockName = "r.sock",
): Promise<Receiver> {
  const config = join(dir, "ssh_config");
  const fwd = `    RemoteForward /tmp/so-probe.sock ${join(dir, sockName)}\n`;
  await writeFile(
    config,
    [
      "Host probe-host probe-host-code\n    HostName box.invalid\n",
      `Host probe-host\n${fwd}`,
      "Host elsewhere elsewhere-code\n    HostName box.invalid\n",
      `Host elsewhere\n    RemoteForward /tmp/so-probe.sock ${join(dir, "other.sock")}\n`,
      `Host nocode\n    HostName box.invalid\n${fwd}`,
      `Host leaky leaky-code\n    HostName box.invalid\n${fwd}`,
    ].join(""),
  );
  return startReceiver(dir, {
    args: ["--ssh-config", config, ...args],
    sockName,
  });
}
const pathLine = (path: unknown, host: unknown, kind: unknown = "dir") =>
  `${JSON.stringify({ path, kind, host })}\n`;

// The one call that must outlast the ordinary ACK. Only the test that writes `slow-obs` pays it.
const SLOW_OBS_MS = 2_100;

type ObsidianRig = {
  dir: string;
  config: string;
  sock: string;
  env: Record<string, string>;
  rx: Receiver;
};

const jsonFile = async (path: string) => {
  const parsed = jsonOf(z.unknown()).safeParse(await Bun.file(path).text());
  return parsed.success ? parsed.data : undefined;
};

const obsidianData = jsonOf(
  z.object({
    activeProfileId: z.string(),
    autoConnectProfileId: z.string(),
    profiles: z.array(
      z.object({
        id: z.string(),
        remotePath: z.string(),
        host: z.string(),
        username: z.string(),
        proxyCommand: z.string(),
      }),
    ),
  }),
);

/**
 * A receiver that vouches one Obsidian host, with a stand-in helper in place of open-remote.ts. The
 * helper answers at once unless the test wrote `slow-obs` into its HOME; then that one call sleeps
 * SLOW_OBS_MS, longer than the ordinary ACK_MS, so the sender must hold on for setup.
 */
async function obsidianRig(): Promise<ObsidianRig> {
  const dir = await scratch();
  const config = join(dir, "ssh-config");
  const sock = join(dir, "r.sock");
  await writeFile(
    config,
    `Host probe-host\n HostName box.invalid\n User remote-user\n Port 2226\n ProxyJump jump.invalid\n RemoteForward /tmp/probe.sock ${sock}\nHost elsewhere\n HostName elsewhere.invalid\n`,
  );
  const helper = join(dir, "obs-helper.ts");
  const module = join(dirname(dirname(TOOL)), "config/obsidian/open-remote.ts");
  await writeFile(
    helper,
    `
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { RemoteRequest, shadowPath, prepareShadow } from ${JSON.stringify(module)};
const parsed = RemoteRequest.safeParse(JSON.parse(await Bun.stdin.text()));
if (!parsed.success) process.exit(2);
const req = parsed.data;
if (req.action === 'forget') {
 await Bun.write(join(process.env.HOME, 'forget-request'), JSON.stringify(req));
 process.exit(0);
}
if (await Bun.file(join(process.env.HOME, 'fail-obs')).exists()) process.exit(7);
if (await Bun.file(join(process.env.HOME, 'slow-obs')).exists()) await Bun.sleep(${SLOW_OBS_MS});
const target = await shadowPath(req);
const plugin = join(target, '.obsidian/plugins/remote-ssh');
await mkdir(plugin, {recursive:true});
for (const file of ['main.js','manifest.json']) await Bun.write(join(plugin,file), '{}');
if ((await prepareShadow(target, req)).isErr()) process.exit(2);
await Bun.write(join(process.env.HOME, 'shadow'), target);
`,
  );
  const rx = await startReceiver(dir, {
    args: ["--ssh-config", config],
    env: { HOME: dir, SMART_OPEN_OBSIDIAN_OPENER: helper },
  });
  return {
    dir,
    config,
    sock,
    env: { SMART_OPEN_SOCKET: rx.sock, SMART_OPEN_SSH_HOST: "probe-host" },
    rx,
  };
}

describe("Obsidian sender and receiver build a stable shadow only for a vouched directory", () => {
  test.concurrent(
    "the first open waits past the ordinary ACK for setup, then builds the shadow and its plugin data",
    owned(async () => {
      const rig = await obsidianRig();
      await Bun.write(join(rig.dir, "slow-obs"), "1");
      const t0 = performance.now();
      const first = await client(["--app", "obsidian", rig.dir], rig.env);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(ACK_MS);
      expect(first.code).toBe(0);
      expect(first.out).toContain("Obsidian (Remote SSH probe-host)");
      const shadow = await Bun.file(join(rig.dir, "shadow")).text();
      expect(shadow).toContain(join(rig.dir, ".obsidian-remote/vaults"));
      // Obsidian lists a vault by its directory name: host and folder, no identity hash.
      expect(
        shadow.endsWith(`/probe-host--${rig.dir.split("/").at(-1) ?? ""}`),
      ).toBe(true);
      const dataPath = join(shadow, ".obsidian/plugins/remote-ssh/data.json");
      const checked = obsidianData.safeParse(await Bun.file(dataPath).text());
      expect(checked.success).toBe(true);
      if (!checked.success) return;
      const data = checked.data;
      expect(data.autoConnectProfileId).toMatch(/^so-[a-f0-9]{16}$/u);
      expect(data.activeProfileId).toBe(data.autoConnectProfileId);
      expect(data.profiles[0]).toMatchObject({
        id: data.autoConnectProfileId,
        remotePath: rig.dir,
        host: "box.invalid",
        username: "remote-user",
        proxyCommand: "/usr/bin/ssh -q -W %h:%p jump.invalid",
      });
      expect(
        await jsonFile(join(shadow, ".obsidian/community-plugins.json")),
      ).toStrictEqual(["remote-ssh"]);
      expect(await jsonFile(join(shadow, ".obsidian/app.json"))).toStrictEqual({
        promptDelete: false,
      });
      expect(
        await jsonFile(join(shadow, ".obsidian/core-plugins.json")),
      ).toContain("file-explorer");
      expect(await rig.rx.opened()).toStrictEqual([]);
    }),
    15000,
  );

  test.concurrent(
    "a second open reuses the same shadow and keeps the data the user added to it",
    owned(async () => {
      const rig = await obsidianRig();
      expect((await client(["--app", "obsidian", rig.dir], rig.env)).code).toBe(
        0,
      );
      const shadow = await Bun.file(join(rig.dir, "shadow")).text();
      const dataPath = join(shadow, ".obsidian/plugins/remote-ssh/data.json");
      const checked = obsidianData.safeParse(await Bun.file(dataPath).text());
      expect(checked.success).toBe(true);
      if (!checked.success) return;
      await Bun.write(
        dataPath,
        JSON.stringify({
          ...checked.data,
          hostKeyStore: { keep: true },
          secrets: { keep: "secret" },
        }),
      );
      expect((await client(["--app", "obsidian", rig.dir], rig.env)).code).toBe(
        0,
      );
      expect(await Bun.file(join(rig.dir, "shadow")).text()).toBe(shadow);
      expect(await jsonFile(dataPath)).toMatchObject({
        hostKeyStore: { keep: true },
        secrets: { keep: "secret" },
      });
      expect(await rig.rx.opened()).toStrictEqual([]);
    }),
    15000,
  );

  test.concurrent(
    "--forget hands the helper the alias, host and user of the vouched directory",
    owned(async () => {
      const rig = await obsidianRig();
      expect(
        (await client(["--app", "obsidian", "--forget", rig.dir], rig.env))
          .code,
      ).toBe(0);
      expect(await jsonFile(join(rig.dir, "forget-request"))).toMatchObject({
        action: "forget",
        alias: "probe-host",
        path: rig.dir,
        hostname: "box.invalid",
        user: "remote-user",
      });
      expect(await rig.rx.opened()).toStrictEqual([]);
    }),
    15000,
  );

  test.concurrent(
    "requests outside the vouched directory are refused and leave the shadow's data as it was",
    owned(async () => {
      const rig = await obsidianRig();
      expect((await client(["--app", "obsidian", rig.dir], rig.env)).code).toBe(
        0,
      );
      const shadow = await Bun.file(join(rig.dir, "shadow")).text();
      const dataPath = join(shadow, ".obsidian/plugins/remote-ssh/data.json");
      const before = await Bun.file(dataPath).text();
      const dir = rig.dir;
      for (const request of [
        { app: "obsidian", path: dir, host: "elsewhere", kind: "dir" },
        { app: "obsidian", path: dir, host: "probe-host", kind: "file" },
        { app: "unrecognised", path: dir, host: "probe-host", kind: "dir" },
        {
          app: "obsidian",
          action: "forget",
          path: dir,
          host: "elsewhere",
          kind: "dir",
        },
        {
          app: "vscode",
          action: "forget",
          path: dir,
          host: "probe-host",
          kind: "dir",
        },
        {
          app: "obsidian",
          action: "erase",
          path: dir,
          host: "probe-host",
          kind: "dir",
        },
      ])
        expect(
          (await ask(rig.sock, `${JSON.stringify(request)}\n`)).reply,
        ).toStartWith("refused:");
      expect(await Bun.file(dataPath).text()).toBe(before);
      expect(
        (await client(["--app", "obsidian", rig.config], rig.env)).code,
      ).toBe(1);
      expect(
        (
          await client(
            ["--app", "obsidian", "https://example.invalid"],
            rig.env,
          )
        ).code,
      ).toBe(1);
      expect((await client(["--app", "unknown", dir], rig.env)).code).not.toBe(
        0,
      );
      expect(
        (await client(["--app", "obsidian", "--here", dir], rig.env)).code,
      ).not.toBe(0);
      expect(await rig.rx.opened()).toStrictEqual([]);
    }),
    15000,
  );

  test.concurrent(
    "a failed setup is reported as one, and a receiver that is not running is a failure too",
    owned(async () => {
      const rig = await obsidianRig();
      await Bun.write(join(rig.dir, "fail-obs"), "1");
      const failed = await client(["--app", "obsidian", rig.dir], rig.env);
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("Obsidian setup failed");
      expect(
        (
          await client(["--app", "obsidian", rig.dir], {
            ...rig.env,
            SMART_OPEN_SOCKET: join(rig.dir, "missing.sock"),
          })
        ).code,
      ).toBe(1);
      expect(await rig.rx.opened()).toStrictEqual([]);
    }),
    15000,
  );
});

describe("paths over a live forward", () => {
  test(
    "a path goes to the client as a VS Code Remote-SSH URL on the named host, not to this machine",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        `sent to the client's VS Code (ssh-remote+probe-host-code): ${dir}`,
      );
      expect(await rx.opened(1)).toStrictEqual([
        `vscode://vscode-remote/ssh-remote+probe-host-code${dir}`,
      ]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "each path segment is percent-encoded, so `#`, `?` and spaces stay in the path",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      expect(
        (await ask(rx.sock, pathLine("/w/a b/c#d?e", "probe-host"))).reply,
      ).toBe("ok");
      expect(await rx.opened(1)).toStrictEqual([
        "vscode://vscode-remote/ssh-remote+probe-host-code/w/a%20b/c%23d%3Fe",
      ]);
    }),
  );

  test(
    "a host whose ssh config does not forward to THIS receiver is refused, and the client opens nothing anywhere",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      for (const host of ["elsewhere", "unknown-host"]) {
        const r = await client([dir], {
          SMART_OPEN_SOCKET: rx.sock,
          SMART_OPEN_LOCAL_OPENER: local,
          SMART_OPEN_SSH_HOST: host,
        });
        expect(r.code).toBe(1);
        expect(r.err).toContain(`${host} does not forward smart-open`);
        expect(r.err).toContain("--here");
      }
      expect(await rx.opened()).toStrictEqual([]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "a forward whose socket name carries no alias is refused, and the repair names the socket name",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: undefined,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("forward names no client alias");
      expect(r.err).toContain("smart-open-%r--%n.sock");
      expect(await rx.opened()).toStrictEqual([]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "the alias is read from the newest forward's socket name: no environment, no relogin",
    owned(async () => {
      const dir = await scratch();
      const user = userInfo().username;
      // An older dead bind for another alias: present, but not the newest.
      const stale = join(dir, `smart-open-${user}--elsewhere.sock`);
      const holder = Bun.spawn(
        [
          "bun",
          "-e",
          `Bun.listen({ unix: ${JSON.stringify(stale)}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      cleanupLater(async () => {
        holder.kill();
        await holder.exited;
      });
      for (let i = 0; i < 200 && !(await entryExists(stale)); i++)
        await Bun.sleep(25);
      holder.kill("SIGKILL");
      await holder.exited;
      await Bun.sleep(20);
      const rx = await pathReceiver(
        dir,
        [],
        `smart-open-${user}--probe-host.sock`,
      );
      await writeFile(
        join(dir, `smart-open-someone-else--probe-host.sock`),
        "",
      );
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET_DIR: dir,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: undefined,
        SMART_OPEN_SOCKET: undefined,
      });
      expect(r.code).toBe(0);
      expect(await rx.opened(1)).toStrictEqual([
        `vscode://vscode-remote/ssh-remote+probe-host-code${dir}`,
      ]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "a pinned SMART_OPEN_SOCKET also yields its alias from the name",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir, [], "pinned--probe-host.sock");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_SSH_HOST: undefined,
      });
      expect(r.code).toBe(0);
      expect(await rx.opened(1)).toStrictEqual([
        `vscode://vscode-remote/ssh-remote+probe-host-code${dir}`,
      ]);
    }),
  );

  test.each([
    [
      "a relative path",
      pathLine("w/x", "probe-host"),
      "refused: path must be absolute",
    ],
    [
      "a path with a control character",
      pathLine("/w/\u0007", "probe-host"),
      "refused: path must be absolute",
    ],
    [
      "a path that is not a string",
      pathLine(42, "probe-host"),
      "refused: path must be absolute",
    ],
    [
      "a host that reads as an ssh option",
      pathLine("/w", "-oProxyCommand=x"),
      "refused: not an ssh host alias",
    ],
    [
      "a host with a space",
      pathLine("/w", "probe-host x"),
      "refused: not an ssh host alias",
    ],
    [
      "a path with a lone surrogate (encodeURIComponent would throw)",
      pathLine("/a/\uD800", "probe-host"),
      "refused: path must be absolute",
    ],
    [
      "a kind that is neither file nor dir",
      pathLine("/w", "probe-host", "link"),
      "refused: kind must be file or dir",
    ],
    [
      "a folder whose name ends in :<digits> (VS Code would read a line number)",
      pathLine("/w/run:2", "probe-host"),
      "refused: a folder whose name ends in :<digits> cannot be opened by URL",
    ],
    [
      "a host that is not a string",
      pathLine("/w", 7),
      "refused: no ssh host (the remote's forward names no client alias)",
    ],
  ])(
    "refuses %s, costs no token, and never runs the opener",
    async (_name, payload, reply) => {
      const dir = await scratch();
      const rx = await pathReceiver(dir, [
        "--burst",
        "1",
        "--refill-ms",
        "600000",
      ]);
      expect((await ask(rx.sock, payload)).reply).toBe(reply);
      expect((await ask(rx.sock, pathLine("/w", "probe-host"))).reply).toBe(
        "ok",
      );
      expect(await rx.opened(1)).toStrictEqual([
        "vscode://vscode-remote/ssh-remote+probe-host-code/w",
      ]);
    },
  );

  test(
    "a file gets `:1`, the only suffix VS Code reads as a file rather than a folder",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      const file = join(dir, "notes.md");
      await writeFile(file, "x");
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([file], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(0);
      expect(await rx.opened(1)).toStrictEqual([
        `vscode://vscode-remote/ssh-remote+probe-host-code${file}:1`,
      ]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "the receiver survives a request that once crashed it, and keeps serving",
    owned(async () => {
      const rx = await pathReceiver(await scratch());
      await ask(rx.sock, pathLine("/a/\uD800", "probe-host"));
      expect((await ask(rx.sock, pathLine("/w", "probe-host"))).reply).toBe(
        "ok",
      );
    }),
  );

  test.each([
    ["nocode", "nocode-code must reach the same box as nocode"],
    ["leaky", "leaky-code must reach the same box as leaky"],
  ])(
    "an editor alias that is missing or carries the forward is refused (%s)",
    async (host, reply) => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: host,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain(reply);
      expect(r.err).toContain("config.local");
      expect(await rx.opened()).toStrictEqual([]);
      expect(await localOpened()).toStrictEqual([]);
    },
  );

  test(
    "a busy client stops a path too: nothing opens anywhere, and the second target is the one refused",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir, [
        "--burst",
        "1",
        "--refill-ms",
        "600000",
      ]);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const second = join(dir, "sub");
      await mkdir(second);
      const r = await client([dir, second], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("busy: rate limit");
      expect(r.err).toContain("--here");
      expect(await rx.opened(1)).toStrictEqual([
        `vscode://vscode-remote/ssh-remote+probe-host-code${dir}`,
      ]);
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "path requests share the URL bucket",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir, [
        "--burst",
        "1",
        "--refill-ms",
        "600000",
      ]);
      expect((await ask(rx.sock, pathLine("/w", "probe-host"))).reply).toBe(
        "ok",
      );
      expect((await ask(rx.sock, line("https://probe.invalid/a"))).reply).toBe(
        "busy: rate limit",
      );
    }),
  );

  test(
    "--here opens a path on this machine and never touches the client",
    owned(async () => {
      const dir = await scratch();
      const rx = await pathReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["--here", dir], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(0);
      expect(await localOpened(1)).toStrictEqual([dir]);
      expect(await rx.opened()).toStrictEqual([]);
    }),
  );

  test(
    "a client that accepts but never answers: the path is NOT opened here (nobody is at this screen)",
    owned(async () => {
      const dir = await scratch();
      const sock = join(dir, "silent.sock");
      await silentListener(sock);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("did not open");
      expect(r.err).toContain(`accepted but sent no ok within ${ACK_MS} ms`);
      expect(await localOpened()).toStrictEqual([]);
    }),
    15000,
  );

  test(
    "a receiver from before path requests is named, with how to restart it",
    owned(async () => {
      const dir = await scratch();
      const sock = join(dir, "old.sock");
      const old = Bun.spawn(
        [
          "bun",
          "-e",
          `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data(s) { s.end("refused: only http(s) URLs\\n"); } } }); setInterval(() => {}, 1000);`,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      cleanupLater(async () => {
        old.kill();
        await old.exited;
      });
      for (let i = 0; i < 200 && !(await entryExists(sock)); i++)
        await Bun.sleep(25);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("predates folder support");
      expect(r.err).toContain("launchctl kickstart");
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "a dead bind means nobody is attached: it is removed and the path opens here",
    owned(async () => {
      const dir = await scratch();
      const sock = join(dir, "dead.sock");
      const holder = Bun.spawn(
        [
          "bun",
          "-e",
          `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      cleanupLater(async () => {
        holder.kill();
        await holder.exited;
      });
      for (let i = 0; i < 200 && !(await entryExists(sock)); i++)
        await Bun.sleep(25);
      holder.kill("SIGKILL");
      await holder.exited;
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(0);
      expect(await localOpened(1)).toStrictEqual([dir]);
      expect(r.err).toContain("had no listener");
    }),
  );
});

// ---- Over ssh, this machine's screen is not the one being looked at: a target the client cannot
// take is said, never opened here (unless --here). And opening here never hangs in silence.
const OVER_SSH = { SSH_CONNECTION: "100.81.222.57 60778 100.110.117.86 2222" };

describe("a shell over ssh never opens on this machine's own screen", () => {
  test(
    "no forward: the URL is not opened, is printed for the terminal, and the repair is named",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/ssh"], {
        ...OVER_SSH,
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(1);
      expect(r.out.trim()).toBe("https://probe.invalid/ssh");
      expect(r.err).toContain(
        "not opened — no forward from your machine reaches this shell",
      );
      // Each line names one thing: what was searched (the pinned path here), the fix, the escape.
      expect(r.err).toContain(
        `looked for: ${join(dir, "absent.sock")} (none bound)`,
      );
      expect(r.err).toContain(
        "fix:  on your machine, reattach: herdr --remote <alias>",
      );
      expect(r.err).toContain("Tag smart-open");
      expect(r.err).toContain("o --here <url>");
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "no forward: a path is not opened either",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        ...OVER_SSH,
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("not opened");
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "a scheme the client refuses is not opened here either, and the refusal is quoted",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["mailto:probe@invalid"], {
        ...OVER_SSH,
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        "the client receiver refused mailto:probe@invalid",
      );
      expect(await localOpened()).toStrictEqual([]);
    }),
  );

  test(
    "--here still opens on this machine",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["--here", "https://probe.invalid/forced"], {
        ...OVER_SSH,
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/forced",
      ]);
    }),
  );

  test(
    "with a live forward nothing changes: the client gets it",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const r = await client(["https://probe.invalid/live"], {
        ...OVER_SSH,
        SMART_OPEN_SOCKET: rx.sock,
      });
      expect(r.code).toBe(0);
      expect(await rx.opened(1)).toStrictEqual(["https://probe.invalid/live"]);
    }),
  );
});

// ---- Loopback ssh (2026-11-10 report, R99-U26): an ssh session whose client address is loopback is the
// terminal on THIS machine (WSL mirrored networking), so with no live forward its target opens here.
// A remote client keeps the refusal above; a live forward still goes to the client first.
const LOOPBACK_CLIENTS = ["::1", "127.0.0.1", "::ffff:127.0.0.1", "127.12.3.4"];
const REMOTE_CLIENTS = ["100.81.222.57", "2001:db8::1", "::ffff:10.0.0.7"];
const sshFrom = (addr: string) => ({
  SSH_CONNECTION: `${addr} 47574 ::1 2226`,
});

// A bind left behind by a dropped connection: a listener that was SIGKILLed, its file still there.
async function deadBind(dir: string, name: string): Promise<string> {
  const sock = join(dir, name);
  const holder = Bun.spawn(
    [
      "bun",
      "-e",
      `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  cleanupLater(async () => {
    holder.kill();
    await holder.exited;
  });
  for (let i = 0; i < 200 && !(await entryExists(sock)); i++)
    await Bun.sleep(25);
  holder.kill("SIGKILL");
  await holder.exited;
  return sock;
}

describe("a loopback ssh session opens on this machine when no forward answers", () => {
  test.each(LOOPBACK_CLIENTS)(
    "client %s with a dead forward: the URL opens here, exit 0",
    async (addr) => {
      const dir = await scratch();
      const sock = await deadBind(dir, "dead.sock");
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/loop"], {
        ...sshFrom(addr),
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(r.err).toContain("had no listener");
      expect(r.err).toContain("opening here");
      expect(r.err).not.toContain("not opened");
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/loop",
      ]);
    },
  );

  test.each(LOOPBACK_CLIENTS)(
    "client %s with a dead forward: a path opens here, exit 0",
    async (addr) => {
      const dir = await scratch();
      const sock = await deadBind(dir, "dead.sock");
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client([dir], {
        ...sshFrom(addr),
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SSH_HOST: "probe-host",
      });
      expect(r.code).toBe(0);
      expect(r.err).not.toContain("not opened");
      expect(await localOpened(1)).toStrictEqual([dir]);
    },
  );

  test(
    "loopback with no socket at all opens here silently",
    owned(async () => {
      const dir = await scratch();
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/quiet"], {
        ...sshFrom("::1"),
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/quiet",
      ]);
    }),
  );

  test.each(LOOPBACK_CLIENTS)(
    "client %s with a live forward: the client gets it, nothing opens here",
    async (addr) => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/live-loop"], {
        ...sshFrom(addr),
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(await rx.opened(1)).toStrictEqual([
        "https://probe.invalid/live-loop",
      ]);
      expect(await localOpened()).toStrictEqual([]);
    },
  );
});

describe("a remote ssh client keeps the refusal with a dead forward", () => {
  test.each(REMOTE_CLIENTS)(
    "client %s with a dead forward: not opened here, exit 1",
    async (addr) => {
      const dir = await scratch();
      const sock = await deadBind(dir, "dead.sock");
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/remote"], {
        ...sshFrom(addr),
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(1);
      expect(r.out.trim()).toBe("https://probe.invalid/remote");
      expect(r.err).toContain(
        "not opened — no forward from your machine reaches this shell",
      );
      expect(await localOpened()).toStrictEqual([]);
    },
  );
});

describe("opening on this machine is bounded", () => {
  test(
    "an opener that never returns is stopped at 3 s and reported, not waited out silently",
    owned(async () => {
      const dir = await scratch();
      const [local] = await recorder(dir, "local-opened", 30);
      const started = performance.now();
      const r = await client(["https://probe.invalid/hang"], {
        SMART_OPEN_SOCKET: join(dir, "absent.sock"),
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SAY_AFTER_MS: "400",
      });
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(r.code).toBe(1);
      expect(r.err).toContain("waiting for ");
      expect(r.err).toContain("(gives up after 3 s)…");
      expect(r.err).toContain("did not return within 3 s and was stopped");
    }),
    15000,
  );
});

// ---- Tiger ledger SO-1 (R3-R7): what the socket's reachable-by-every-process-of-the-user exposure
// may make the Mac do, and what the client says when it cannot reach it. Timings carry wide margins
// (a serial 3 x 1 s run takes >= 3 s; the assertion is < 2.5 s) so a loaded machine does not flake.

describe("the token bucket, on a clock the test moves", () => {
  test.concurrent(
    "R3: the bucket refills one open per --refill-ms",
    owned(() => {
      const take = tokenBucket(1, 1500, 0);
      expect([take(0), take(1499), take(1500), take(1500)]).toStrictEqual([
        true,
        false,
        true,
        false,
      ]);
    }),
  );

  test.concurrent(
    "R3: time spent with a full bucket earns nothing toward the next refill",
    owned(() => {
      const take = tokenBucket(1, 1500, 0);
      expect(take(1000)).toBe(true); // idle, bucket full: this second must not be banked
      // 1.7 s since start, but only 0.7 s since the open that emptied it
      expect([take(1700), take(2499), take(2500)]).toStrictEqual([
        false,
        false,
        true,
      ]);
    }),
  );

  test.concurrent(
    "R3: time beyond a whole refill carries over, and a long quiet earns only the burst",
    owned(() => {
      const take = tokenBucket(2, 1000, 0);
      expect([take(0), take(0), take(1500), take(1500)]).toStrictEqual([
        true,
        true,
        true,
        false,
      ]);
      expect(take(2000)).toBe(true);
      expect([take(100_000), take(100_000), take(100_000)]).toStrictEqual([
        true,
        true,
        false,
      ]);
    }),
  );
});

describe("receiver bounds", () => {
  test.concurrent(
    "R3: a burst is spent, then requests are told busy; only the allowed opens ever run",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--burst", "3", "--refill-ms", "600000"],
      });
      const replies: string[] = [];
      for (let i = 0; i < 5; i++)
        replies.push(
          (await ask(rx.sock, line(`https://probe.invalid/${i}`))).reply,
        );
      expect(replies).toStrictEqual([
        "ok",
        "ok",
        "ok",
        "busy: rate limit",
        "busy: rate limit",
      ]);
      expect(await rx.opened(3)).toHaveLength(3);
    }),
  );

  test.concurrent(
    "R3: a flood of 100 concurrent valid requests opens exactly the burst",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: [
          "--burst",
          "5",
          "--refill-ms",
          "600000",
          "--max-connections",
          "200",
        ],
      });
      const answers = await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          ask(rx.sock, line(`https://probe.invalid/flood${i}`)),
        ),
      );
      const ok = answers.filter((a) => a.reply === "ok");
      const busy = answers.filter((a) => a.reply === "busy: rate limit");
      expect([ok.length, busy.length]).toStrictEqual([5, 95]);
      expect(await rx.opened(5)).toHaveLength(5);
    }),
  );

  // The refill rule itself is tested on the bucket with a clock the test moves (below). Here only:
  // --refill-ms reaches the receiver's bucket and its clock runs. A slow machine only adds time.
  test.concurrent(
    "R3: --refill-ms reaches the receiver, which refills on its own clock",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--burst", "1", "--refill-ms", "50"],
      });
      expect((await ask(rx.sock, line("https://probe.invalid/a"))).reply).toBe(
        "ok",
      );
      await Bun.sleep(200);
      expect((await ask(rx.sock, line("https://probe.invalid/b"))).reply).toBe(
        "ok",
      );
    }),
    15000,
  );

  test.concurrent(
    "R3: a request that is not a valid http(s) URL costs no token",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--burst", "1", "--refill-ms", "600000"],
      });
      for (let i = 0; i < 5; i++)
        await ask(rx.sock, line("file:///etc/passwd"));
      expect((await ask(rx.sock, line("https://probe.invalid/a"))).reply).toBe(
        "ok",
      );
      expect((await ask(rx.sock, line("https://probe.invalid/b"))).reply).toBe(
        "busy: rate limit",
      );
    }),
  );

  test(
    "R4: a slow opener does not serialise requests, nor stall the others",
    owned(async () => {
      const dir = await scratch();
      const [slow] = await recorder(dir, "slow", 1);
      const rx = await startReceiver(dir, { opener: slow });
      const t0 = performance.now();
      const three = Promise.all(
        [1, 2, 3].map((i) =>
          ask(rx.sock, line(`https://probe.invalid/slow${i}`)),
        ),
      );
      await Bun.sleep(150); // all three openers are now mid-sleep
      const t1 = performance.now();
      const bad = await ask(rx.sock, line("file:///etc/passwd"));
      expect(bad.reply).toBe("refused: only http(s) URLs");
      expect(performance.now() - t1).toBeLessThan(600); // answered while openers still run
      expect((await three).map((a) => a.reply)).toStrictEqual([
        "ok",
        "ok",
        "ok",
      ]);
      expect(performance.now() - t0).toBeLessThan(2_500); // serial would be >= 3 s
    }),
    15000,
  );

  test.concurrent(
    "R5: an opener that cannot be spawned is a refusal on the wire, and the receiver lives on",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        opener: "/nonexistent/opener",
      });
      for (const n of [1, 2]) {
        expect(
          (await ask(rx.sock, line(`https://probe.invalid/${n}`))).reply,
        ).toBe("refused: opener unavailable");
      }
    }),
  );

  test(
    "R4: an opener that outlives --open-timeout-ms is killed and reported",
    owned(async () => {
      const dir = await scratch();
      const [hang, hangOpened] = await recorder(dir, "hang", 30);
      const rx = await startReceiver(dir, {
        opener: hang,
        args: ["--open-timeout-ms", "1000"],
      });
      const t0 = performance.now();
      const a = await ask(rx.sock, line("https://probe.invalid/hang"), 10_000);
      expect(a.reply).toBe("refused: opener timed out");
      expect(performance.now() - t0).toBeLessThan(4_000);
      expect(await hangOpened(1)).toHaveLength(1); // it did start; it was the timeout that ended it
    }),
    15000,
  );

  test.concurrent(
    "R5: held-open connections past --max-connections are told busy, and a freed slot is reusable",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--max-connections", "2", "--idle-ms", "60000"],
      });
      const release = [await hold(rx.sock), await hold(rx.sock)];
      let saturation = await ask(rx.sock, "\n");
      for (
        let i = 0;
        i < 20 && saturation.reply !== "busy: too many connections";
        i++
      ) {
        await Bun.sleep(25);
        saturation = await ask(rx.sock, "\n");
      }
      expect(saturation.reply).toBe("busy: too many connections");
      release[0]?.();
      await Bun.sleep(150);
      expect((await ask(rx.sock, line("https://probe.invalid/b"))).reply).toBe(
        "ok",
      );
    }),
  );

  test.concurrent(
    "R5: a connection that never delivers its line is dropped at --idle-ms and frees its slot",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--max-connections", "1", "--idle-ms", "200"],
      });
      const holder = ask(rx.sock, "", 3_000); // connects, sends nothing
      expect((await holder).reply).toBe("refused: idle timeout");
      expect((await ask(rx.sock, line("https://probe.invalid/a"))).reply).toBe(
        "ok",
      );
    }),
  );

  test.concurrent(
    "a second chunk on a connection never makes the same request run twice",
    owned(async () => {
      const dir = await scratch();
      const [slow, slowOpened] = await recorder(dir, "slow", 0.6);
      const rx = await startReceiver(dir, { opener: slow });
      const { promise, resolve } = Promise.withResolvers<string>();
      let reply = "";
      const conn = await Bun.connect({
        unix: rx.sock,
        socket: {
          open: (s) => void s.write(line("https://probe.invalid/once")),
          data: (_s, c) => {
            reply += c.toString();
            if (reply.includes("\n")) resolve(reply.trim());
          },
          close() {},
          error() {},
        },
      });
      await Bun.sleep(150); // the opener is running; the request line has been taken
      conn.write(line("https://probe.invalid/once")); // a second chunk, same bytes
      expect(await promise).toBe("ok");
      await Bun.sleep(200);
      expect(await slowOpened(1)).toStrictEqual(["https://probe.invalid/once"]);
    }),
    15000,
  );

  test.each([
    ["--burst", "0"],
    ["--burst", "1.5"],
    ["--refill-ms", "-1"],
    ["--max-connections", "0"],
    ["--settle-ms", "0"],
    ["--idle-ms", "3000000000"], // > 2^31-1: setTimeout would fire it after ~1 ms
  ])(
    "a limit of %s %s is rejected at startup (exit 2), not run unbounded",
    async (flag, value) => {
      const p = Bun.spawn(
        [
          "bun",
          RECEIVE,
          "--socket",
          join(await scratch(), "r.sock"),
          `${flag}=${value}`, // `--flag -1` would read -1 as another flag
        ],
        {
          stdout: "ignore",
          stderr: "pipe",
          signal: AbortSignal.timeout(20_000),
          killSignal: "SIGKILL",
        },
      );
      const [code, err] = await Promise.all([
        p.exited,
        new Response(p.stderr).text(),
      ]);
      expect(code).toBe(2);
      expect(err).toContain("must be an integer from 1 to 2147483647");
    },
  );
});

describe("client under the receiver's limits", () => {
  test.concurrent(
    "R3/R7: busy is reported and nothing is opened anywhere (exit 1)",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir, {
        args: ["--burst", "1", "--refill-ms", "600000"],
      });
      const [local, localOpened] = await recorder(dir, "local-opened");
      const env = {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      };
      expect((await client(["https://probe.invalid/one"], env)).code).toBe(0);
      const second = await client(["https://probe.invalid/two"], env);
      expect(second.code).toBe(1);
      expect(second.err).toContain("the client is busy (busy: rate limit)");
      expect(second.err).toContain("--here"); // and says what to do about it
      expect(await localOpened()).toStrictEqual([]);
      expect(await rx.opened(1)).toStrictEqual(["https://probe.invalid/one"]);
    }),
  );

  test.concurrent(
    "R7: a socket that accepts but never answers is named, then the URL opens here",
    owned(async () => {
      const dir = await scratch();
      const sock = join(dir, "mute.sock");
      await silentListener(sock);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/mute"], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(r.err).toContain("accepted but sent no ok within 2000 ms");
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/mute",
      ]);
    }),
    15000,
  );

  test.concurrent(
    "R7: a refusal quotes the receiver's own reason",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir);
      const [local] = await recorder(dir, "local-opened");
      const r = await client(["mailto:probe@invalid"], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.err).toContain("(refused: only http(s) URLs)");
    }),
  );
});

describe("unlinkIfSame (R6: remove the dead bind we probed, never a live one re-bound over it)", () => {
  test.concurrent(
    "removes the very file it was told about",
    owned(async () => {
      const dir = await scratch();
      const path = join(dir, "bind");
      await writeFile(path, "dead");
      const seen = await settled(fileKey(path));
      expect(seen).toBeDefined();
      if (seen === undefined) return;
      expect(await unlinkIfSame(path, seen)).toBe(true);
      expect(await entryExists(path)).toBe(false);
    }),
  );

  test.concurrent(
    "leaves a different file that now sits at the path (a newer connection re-bound it)",
    owned(async () => {
      const dir = await scratch();
      const path = join(dir, "bind");
      await writeFile(path, "dead");
      const seen = await settled(fileKey(path));
      expect(seen).toBeDefined();
      if (seen === undefined) return;
      // Atomic replacement: the new file entryExists before the old one is released, so inodes differ.
      await writeFile(join(dir, "newer"), "live");
      await rename(join(dir, "newer"), path);
      expect(await unlinkIfSame(path, seen)).toBe(false);
      expect(await readFile(path, "utf8")).toBe("live");
    }),
  );

  test.concurrent(
    "a path that is already gone is not an error",
    owned(async () => {
      const dir = await scratch();
      const path = join(dir, "bind");
      await writeFile(path, "dead");
      const seen = await settled(fileKey(path));
      expect(seen).toBeDefined();
      if (seen === undefined) return;
      await rm(path);
      expect(await unlinkIfSame(path, seen)).toBe(false);
    }),
  );

  test.concurrent(
    "a path it cannot remove is `did not remove`, never an exception (the URL still has to open)",
    owned(async () => {
      // Same device+inode as itself, but unlink(2) on a directory fails (EISDIR/EPERM).
      const dir = await scratch();
      const seen = await settled(fileKey(dir));
      expect(seen).toBeDefined();
      if (seen === undefined) return;
      expect(await unlinkIfSame(dir, seen)).toBe(false);
      expect(await entryExists(dir)).toBe(true);
    }),
  );
});

// ---- Review findings (an independent read of receive.ts / smart-open.ts, then verified by
// experiment before acting): which claims held, which were refuted, and what each now pins.

/** A client that does NOT hang up after the reply — what a hostile or buggy peer does. */
async function stubborn(sock: string, payload: string) {
  let reply = "";
  const answered = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const conn = await Bun.connect({
    unix: sock,
    socket: {
      open: (s) => {
        if (payload !== "") s.write(payload);
      },
      data: (_s, c) => {
        reply += c.toString();
        if (reply.includes("\n")) answered.resolve();
      },
      close() {
        closed.resolve();
      },
      error() {
        closed.resolve();
      },
    },
  });
  cleanupLater(async () => {
    conn.terminate();
    await closed.promise;
  });
  return {
    conn,
    reply: () => reply.trim(),
    // Events, not pauses: the first reply line arrived / the connection ended (by either side).
    answered: answered.promise,
    closed: closed.promise,
  };
}

/** Wait for `event` with a generous deadline; a missed event is left to the caller's expectations. */
const until = (event: Promise<void>, ms = 10_000) =>
  Promise.race([event, Bun.sleep(ms)]);

/** The pid await recorder() wrote for the opener the receiver spawned, once it has started. */
async function pidOf(dir: string, name: string): Promise<number> {
  const file = join(dir, `${name}.pid`);
  for (let i = 0; i < 200 && !(await entryExists(file)); i++)
    await Bun.sleep(25);
  return Number((await readFile(file, "utf8")).trim());
}
const alive = (pid: number): Promise<boolean> => Promise.resolve(pidAlive(pid));

describe("peers that never hang up (the receiver's own end() must release the slot)", () => {
  test.concurrent(
    "an idle peer that keeps its side open does not hold a slot past --idle-ms",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--max-connections", "1", "--idle-ms", "200"],
      });
      const idle = await stubborn(rx.sock, "");
      await Bun.sleep(700);
      expect(idle.reply()).toBe("refused: idle timeout");
      expect((await ask(rx.sock, line("https://probe.invalid/a"))).reply).toBe(
        "ok",
      );
    }),
    15000,
  );

  test.concurrent(
    "a peer that keeps its side open after the reply does not hold a slot",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--max-connections", "1"],
      });
      const held = await stubborn(rx.sock, line("https://probe.invalid/b1"));
      // The receiver answers, then end()s its side; that close is the slot being released.
      await until(held.answered);
      await until(held.closed);
      expect(held.reply()).toBe("ok");
      expect((await ask(rx.sock, line("https://probe.invalid/b2"))).reply).toBe(
        "ok",
      );
    }),
  );

  test.concurrent(
    "a line sent after the deadline already fired opens nothing",
    owned(async () => {
      const rx = await startReceiver(await scratch(), {
        args: ["--idle-ms", "200"],
      });
      const late = await stubborn(rx.sock, "");
      await Bun.sleep(500);
      late.conn.write(line("https://probe.invalid/late"));
      await Bun.sleep(500);
      expect(await rx.opened()).toStrictEqual([]);
    }),
    15000,
  );

  test.concurrent(
    "a client that vanishes mid-request does not take the receiver down",
    owned(async () => {
      const dir = await scratch();
      const [slow] = await recorder(dir, "slow", 1);
      const rx = await startReceiver(dir, { opener: slow });
      const gone = await stubborn(rx.sock, line("https://probe.invalid/gone"));
      await Bun.sleep(150);
      gone.conn.terminate(); // abrupt, with the opener still running
      await Bun.sleep(1_300); // the opener ends and the receiver tries to answer a dead socket
      expect(
        (await ask(rx.sock, line("https://probe.invalid/after"))).reply,
      ).toBe("ok");
    }),
    15000,
  );
});

describe("answer time: the receiver settles before the client gives up", () => {
  test(
    "the settle window sits below the client's patience",
    owned(() => {
      expect(SETTLE_MS).toBeLessThan(ACK_MS);
    }),
  );

  test(
    "--settle-ms at the client's patience is rejected at startup (exit 2)",
    owned(async () => {
      const p = Bun.spawn(
        [
          "bun",
          RECEIVE,
          "--socket",
          join(await scratch(), "r.sock"),
          `--settle-ms=${ACK_MS}`,
        ],
        {
          stdout: "ignore",
          stderr: "pipe",
          signal: AbortSignal.timeout(20_000),
          killSignal: "SIGKILL",
        },
      );
      const [code, err] = await Promise.all([
        p.exited,
        new Response(p.stderr).text(),
      ]);
      expect(code).toBe(2);
      expect(err).toContain("must be below");
    }),
  );

  test(
    "an opener still starting after --settle-ms is answered ok, then SIGKILLed at --open-timeout-ms",
    owned(async () => {
      const dir = await scratch();
      const [cold] = await recorder(dir, "cold", 30, true);
      const rx = await startReceiver(dir, {
        opener: cold,
        args: ["--settle-ms", "300", "--open-timeout-ms", "1500"],
      });
      const t0 = performance.now();
      const a = await ask(rx.sock, line("https://probe.invalid/cold"), 5_000);
      expect(a.reply).toBe("ok");
      expect(performance.now() - t0).toBeLessThan(1_200); // not held to the opener's end
      const pid = await pidOf(dir, "cold");
      expect(await alive(pid)).toBe(true); // still running: the ok did not wait for it
      await Bun.sleep(2_000);
      expect(await alive(pid)).toBe(false); // the timeout reaped it even though nobody is waiting
    }),
    15000,
  );

  test(
    "a slow `open` is opened once: the client waits, the receiver answers before it gives up",
    owned(async () => {
      const dir = await scratch();
      const [slow, slowOpened] = await recorder(dir, "slow", 3);
      const rx = await startReceiver(dir, { opener: slow }); // default settle window
      const [local, localOpened] = await recorder(dir, "local-opened");
      const t0 = performance.now();
      const r = await client(["https://probe.invalid/slowopen"], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
        SMART_OPEN_SAY_AFTER_MS: "400",
      });
      // A wait past SAY_AFTER_MS is said while it runs, and the result carries how long it took:
      // a slow step must not read as a hang.
      expect(r.err).toContain(
        "smart-open: waiting for the client to open https://probe.invalid/slowopen…",
      );
      expect(r.out).toMatch(
        /^\[success\] opened on the client \(1\.\d s\): https:\/\/probe\.invalid\/slowopen$/mu,
      );
      expect(await localOpened()).toStrictEqual([]); // the old behaviour: client gave up at 2 s, opened here too
      expect(await slowOpened(1)).toStrictEqual([
        "https://probe.invalid/slowopen",
      ]);
      expect(performance.now() - t0).toBeLessThan(ACK_MS + 800);
    }),
    15000,
  );

  test(
    "a fast failure still falls through to this machine (the exit code decides inside the window)",
    owned(async () => {
      const dir = await scratch();
      const rx = await startReceiver(dir, { opener: "false" });
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/fails"], {
        SMART_OPEN_SOCKET: rx.sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.code).toBe(0);
      expect(r.err).toContain("(refused: opener exited 1)");
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/fails",
      ]);
    }),
  );
});

describe("client diagnostics say what actually happened", () => {
  test.concurrent(
    "a listener that hangs up without answering is not called `accepted but silent`",
    owned(async () => {
      const dir = await scratch();
      const sock = join(dir, "hangup.sock");
      const proc = Bun.spawn(
        [
          "bun",
          "-e",
          `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { open() {}, data(s) { s.end(); } } }); process.stdout.write("listening\\n"); setInterval(() => {}, 1000);`,
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      cleanupLater(async () => {
        proc.kill();
        await proc.exited;
      });
      // The listener hangs up only after it has read the request: closing on open races the client's
      // write, and a close with unread data is a reset ("connection error"), not a plain hang-up.
      // The bind creates the file before listen(2) runs: a connect in that gap is refused and reads
      // as a stale socket. Wait for the listener to say it is listening, not for the file.
      const ready = await Promise.race([
        proc.stdout.getReader().read(),
        Bun.sleep(20_000),
      ]);
      expect(typeof ready === "object" && !ready.done).toBe(true);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/hangup"], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.err).toContain("closed the connection without answering");
      expect(r.err).not.toContain("sent no ok");
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/hangup",
      ]);
    }),
  );

  test.concurrent(
    "a socket the client may not connect to is reported as a connect failure",
    owned(async () => {
      if (process.getuid?.() === 0) return; // root connects anyway; nothing to observe
      const dir = await scratch();
      const sock = join(dir, "forbidden.sock");
      await silentListener(sock);
      await chmod(sock, 0o000);
      const [local, localOpened] = await recorder(dir, "local-opened");
      const r = await client(["https://probe.invalid/eacces"], {
        SMART_OPEN_SOCKET: sock,
        SMART_OPEN_LOCAL_OPENER: local,
      });
      expect(r.err).toContain("could not connect (EACCES)");
      expect(await localOpened(1)).toStrictEqual([
        "https://probe.invalid/eacces",
      ]);
    }),
  );
});

describe("request decoding", () => {
  test.concurrent(
    "a multi-byte character split across two chunks reaches the opener intact",
    owned(async () => {
      const rx = await startReceiver(await scratch());
      const url = "https://probe.invalid/日本語";
      const bytes = new TextEncoder().encode(line(url));
      const lead = bytes.findIndex((b) => b >= 0x80);
      const cut = lead + 1; // between the lead byte and the rest of the same character
      const answered = Promise.withResolvers<string>();
      const closed = Promise.withResolvers<void>();
      let reply = "";
      const conn = await Bun.connect({
        unix: rx.sock,
        socket: {
          open: (s) => {
            void s.write(bytes.subarray(0, cut));
          },
          data: (_s, c) => {
            reply += c.toString();
            if (reply.includes("\n")) answered.resolve(reply.trim());
          },
          close() {
            closed.resolve();
          },
          error() {
            closed.resolve();
          },
        },
      });
      cleanupLater(async () => {
        conn.terminate();
        await closed.promise;
      });
      await Bun.sleep(100);
      conn.write(bytes.subarray(cut));
      // Wait for the receiver's answer, not a fixed pause: the opener has finished once it is given.
      expect(await Promise.race([answered.promise, Bun.sleep(5_000)])).toBe(
        "ok",
      );
      expect(await rx.opened(1)).toStrictEqual([url]);
    }),
  );
});
