import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0))
    await rm(home, { recursive: true, force: true });
});
async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
const ObjectJson = jsonOf(z.record(z.string(), z.unknown()));
async function object(path: string): Promise<Record<string, unknown>> {
  const parsed = ObjectJson.safeParse(await readFile(path, "utf8"));
  return parsed.success ? parsed.data : {};
}

function record(value: unknown): Record<string, unknown> {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  return parsed.success ? parsed.data : {};
}

async function fixture() {
  const home = await realpath(
    await mkdtemp(join(tmpdir(), "obs-force-vault-")),
  );
  homes.push(home);
  const registry = join(
    home,
    "Library/Application Support/obsidian/obsidian.json",
  );
  const target = join(home, "new vault #日本語");
  const bin = join(home, "bin");
  for (const dir of [
    target,
    bin,
    join(home, "old"),
    join(home, "other"),
    join(home, "Library/Application Support/obsidian"),
  ])
    await mkdir(dir, { recursive: true });
  const original = {
    vaults: {
      aaaaaaaaaaaaaaaa: {
        path: join(home, "old"),
        ts: 1,
        open: true,
        extra: "keep",
      },
      bbbbbbbbbbbbbbbb: { path: join(home, "other"), ts: 2 },
    },
    cli: false,
    unrelated: { keep: true },
  };
  await writeFile(registry, JSON.stringify(original));
  await writeFile(join(home, "app.json"), '{"readableLineLength":false}');
  await writeFile(
    join(home, "plugins.json"),
    '{"doc-view":{"local":"local-plugins/doc-view"}}',
  );
  for (const name of ["pgrep", "osascript", "open", "kill", "killall"]) {
    await writeFile(
      join(bin, name),
      `#!${process.execPath}
import { existsSync, appendFileSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
const home = process.env.HOME;
const name = ${JSON.stringify(name)};
const args = process.argv.slice(2);
appendFileSync(home+"/events", JSON.stringify([name,...args])+"\\n");
if(name === "pgrep") process.exit(existsSync(home+"/running") ? 0 : 1);
if(name === "osascript") {
  if(existsSync(home+"/refuse")) process.exit(1);
  if(existsSync(home+"/flush")) {
    const path = home+"/Library/Application Support/obsidian/obsidian.json";
    const data = JSON.parse(readFileSync(path,"utf8"));
    data.vaults.cccccccccccccccc = {path:home+"/other",ts:3,open:true};
    writeFileSync(path,JSON.stringify(data));
    writeFileSync(home+"/saved-note.md","pending note saved by graceful quit");
  }
  if(!existsSync(home+"/stuck")) unlinkSync(home+"/running");
}
if(name === "open") {
  if(args[0] === "-a") writeFileSync(home+"/running", "1");
  if(args[0]?.startsWith("obsidian://")) writeFileSync(home+"/opened",args[0]);
}
if(name === "kill" || name === "killall") process.exit(99);
`,
      { mode: 0o755 },
    );
  }
  const env = {
    ...process.env,
    HOME: home,
    DOTFILES: REPO_ROOT,
    PATH: `${bin}:${process.env["PATH"]}`,
    OBSIDIAN_APP_SOURCE: join(home, "app.json"),
    OBSIDIAN_PLUGINS_SOURCE: join(home, "plugins.json"),
    SSH_CONNECTION: "",
    SSH_TTY: "",
    OBS_DRY_RUN: "0",
  };
  const run = async (
    args: string[] = [target],
    overrides: Record<string, string> = {},
    wrapper = false,
  ) => {
    const cmd = wrapper
      ? [
          "zsh",
          "-f",
          "-c",
          'source "$DOTFILES/config/zsh/mac.zsh"; obs "$@"',
          "obs",
          ...args,
        ]
      : [process.execPath, join(import.meta.dir, "open-vault.ts"), ...args];
    const child = Bun.spawn(cmd, {
      env: { ...env, ...overrides },
      cwd: target,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  };
  const events = async () =>
    (await exists(join(home, "events")))
      ? readFile(join(home, "events"), "utf8")
      : "";
  return { home, target, registry, original, run, events, env };
}

test("remote shadow is applied and prepared before trust and opening, including registered retries", async () => {
  const f = await fixture();
  const initial = await object(f.registry);
  initial["vaults"] = {
    ...record(initial["vaults"]),
    parent: { path: f.home },
  };
  await writeFile(f.registry, JSON.stringify(initial));
  await writeFile(
    join(f.home, "plugins.json"),
    JSON.stringify({ "remote-ssh": { local: "local-plugins/doc-view" } }),
  );
  const script = join(f.home, "remote.ts");
  await writeFile(
    script,
    `
import { openVault } from ${JSON.stringify(join(import.meta.dir, "open-vault.ts"))};
import { prepareShadow } from ${JSON.stringify(join(import.meta.dir, "open-remote.ts"))};
import { Result } from ${JSON.stringify(join(REPO_ROOT, "tools/shared/src/result.ts"))};
const target = ${JSON.stringify(f.target)};
const result = await openVault(target, () => prepareShadow(target, {
 alias:'probe-host',path:'/remote/absolute/work',hostname:'box.invalid',port:22,user:'fixture-user'
}), async () => {
 const text = await Bun.file(target+'/.obsidian/plugins/remote-ssh/data.json').text();
 if(!text.includes('autoConnectProfileId') || !text.includes('/remote/absolute/work')) return Result.err({ message: 'not prepared before trust' });
 await Bun.write(process.env.HOME+'/trusted', '1');
 return Result.ok(undefined);
});
if(result.isErr()) console.error(result.error.message);
process.exitCode=result.isOk()?0:2;
`,
  );
  // Resolve dependencies from the repository even though the entry fixture has a temporary HOME.
  const run = async () => {
    const child = Bun.spawn([process.execPath, script], {
      env: { ...f.env, NODE_PATH: join(REPO_ROOT, "node_modules") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [exit, out, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, out, error };
  };
  expect(await run()).toMatchObject({ exit: 0, error: "" });
  expect(await exists(join(f.home, "trusted"))).toBe(true);
  expect(await exists(join(f.home, "opened"))).toBe(true);
  expect(
    Object.values(record((await object(f.registry))["vaults"])).some(
      (value) => record(value)["path"] === f.target,
    ),
  ).toBe(true);
  const state = await object(
    join(f.target, ".obsidian/plugins/remote-ssh/data.json"),
  );
  expect(state["autoConnectProfileId"]).toMatch(/^so-/u);
  // A partially installed registered shadow must be repaired on the next invocation.
  await rm(join(f.target, ".obsidian/plugins/remote-ssh/main.js"));
  expect(await run()).toMatchObject({ exit: 0, error: "" });
  expect(
    await exists(join(f.target, ".obsidian/plugins/remote-ssh/main.js")),
  ).toBe(true);
});

test("WSL obs resolves its default directory and refuses files or extra arguments", async () => {
  const f = await fixture();
  const argsFile = join(f.home, "obs-args");
  await writeFile(
    join(f.home, "bin/smart-open"),
    `#!${process.execPath}\nawait Bun.write(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 },
  );
  const run = async (args: string[]) => {
    const child = Bun.spawn(
      [
        "zsh",
        "-f",
        "-c",
        'source "$DOTFILES/config/zsh/wsl.zsh"; obs "$@"',
        "obs",
        ...args,
      ],
      {
        env: f.env,
        cwd: f.target,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    const [exit, out, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, out, error };
  };
  expect((await run([])).exit).toBe(0);
  expect(await readFile(argsFile, "utf8")).toBe(
    JSON.stringify(["--app", "obsidian", "--", f.target]),
  );
  expect((await run(["--forget"])).exit).toBe(0);
  expect(await readFile(argsFile, "utf8")).toBe(
    JSON.stringify(["--app", "obsidian", "--forget", "--", f.target]),
  );
  expect((await run([f.registry])).exit).toBe(1);
  expect((await run([f.target, f.target])).exit).toBe(1);
});

test("wrapper registers, gracefully saves, retains flushed entries in order, applies only the new vault and opens by ID", async () => {
  const f = await fixture();
  await writeFile(join(f.home, "running"), "1");
  await writeFile(join(f.home, "flush"), "1");
  const result = await f.run([f.target], {}, true);
  expect(result).toMatchObject({ exit: 0, stderr: "" });
  const reg = await object(f.registry);
  expect(reg).toMatchObject(f.original);
  const vaults = record(reg["vaults"]);
  const ids = Object.keys(vaults);
  expect(ids.slice(0, 3)).toStrictEqual([
    "aaaaaaaaaaaaaaaa",
    "bbbbbbbbbbbbbbbb",
    "cccccccccccccccc",
  ]);
  expect(ids).toHaveLength(4);
  const id = ids[3] ?? "";
  expect(id).toMatch(/^[a-f0-9]{16}$/u);
  expect(vaults[id]).toMatchObject({ path: f.target });
  expect(await readFile(join(f.home, "opened"), "utf8")).toBe(
    `obsidian://open?vault=${id}`,
  );
  expect(await readFile(join(f.home, "saved-note.md"), "utf8")).toContain(
    "pending note saved",
  );
  expect(await object(join(f.target, ".obsidian/app.json"))).toStrictEqual({
    readableLineLength: false,
  });
  expect(
    await exists(join(f.target, ".obsidian/plugins/doc-view/main.js")),
  ).toBe(true);
  expect(await exists(join(f.home, "old/.obsidian"))).toBe(false);
  expect(await f.events()).toContain('quit app \\"Obsidian\\"');
  expect(await f.events()).not.toContain('["kill');
  const events = await f.events();
  expect(events.indexOf('["osascript"')).toBeLessThan(
    events.indexOf('["open","-a"'),
  );
  expect(
    await readdir(join(f.home, "Library/Application Support/obsidian")),
  ).toStrictEqual(["obsidian.json"]);
  expect((await f.run([f.target], {}, true)).exit).toBe(0);
  expect(
    Object.keys(record((await object(f.registry))["vaults"])),
  ).toHaveLength(4);
});

test("not running: creates missing registry without quitting", async () => {
  const f = await fixture();
  await rm(f.registry);
  expect((await f.run()).exit).toBe(0);
  expect(
    Object.keys(record((await object(f.registry))["vaults"])),
  ).toHaveLength(1);
  expect(await f.events()).not.toContain("osascript");
});

test("dry-run including default cwd changes nothing and runs no app commands", async () => {
  const f = await fixture();
  const before = await readFile(f.registry, "utf8");
  const result = await f.run([], { OBS_DRY_RUN: "1" }, true);
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain(`register ${f.target}`);
  expect(await readFile(f.registry, "utf8")).toBe(before);
  expect(await exists(join(f.target, ".obsidian"))).toBe(false);
  expect(await f.events()).toBe("");
});

test("registered nested vaults and symlinks keep longest match and encoded path", async () => {
  const f = await fixture();
  const nested = join(f.home, "old/nested");
  const child = join(nested, "child #日本語");
  await mkdir(child, { recursive: true });
  const link = join(f.home, "alias");
  await symlink(child, link);
  await writeFile(
    f.registry,
    JSON.stringify({
      vaults: { outer: { path: join(f.home, "old") }, inner: { path: nested } },
    }),
  );
  const before = await readFile(f.registry, "utf8");
  expect(
    (await f.run([nested], { OBS_DRY_RUN: "1" }, true)).stdout.trim(),
  ).toBe("obsidian://open?vault=inner");
  expect((await f.run([link], { OBS_DRY_RUN: "1" }, true)).stdout.trim()).toBe(
    `obsidian://open?path=${encodeURIComponent(child)}`,
  );
  expect(await readFile(f.registry, "utf8")).toBe(before);
  expect(await f.events()).toBe("");
});

test("quit refusal leaves registry and notes untouched and never launches or kills", async () => {
  const f = await fixture();
  await writeFile(join(f.home, "running"), "1");
  await writeFile(join(f.home, "refuse"), "1");
  await writeFile(
    join(f.target, "note.md"),
    "unsaved fixture remains with app",
  );
  const before = await readFile(f.registry, "utf8");
  const result = await f.run();
  expect(result.exit).toBe(2);
  expect(result.stderr).toContain("refused graceful quit");
  expect(await readFile(f.registry, "utf8")).toBe(before);
  expect(await exists(join(f.home, "running"))).toBe(true);
  expect(await readFile(join(f.target, "note.md"), "utf8")).toBe(
    "unsaved fixture remains with app",
  );
  expect(await f.events()).not.toContain('["open"');
  expect(await f.events()).not.toContain('["kill');
});

test("malformed registry is never replaced", async () => {
  const f = await fixture();
  await writeFile(f.registry, "{broken");
  expect((await f.run()).exit).toBe(2);
  expect(await readFile(f.registry, "utf8")).toBe("{broken");
  expect(await f.events()).toBe("");
});

test("SSH, files, extra arguments, unknown flags and prototype flags refuse before mutation", async () => {
  const f = await fixture();
  const before = await readFile(f.registry, "utf8");
  for (const args of [[f.registry], [f.target, f.target], ["--unknown"]])
    expect((await f.run(args)).exit).not.toBe(0);
  expect(
    (await f.run([f.target], { SSH_CONNECTION: "remote" }, true)).exit,
  ).toBe(1);
  expect((await f.run([f.target], { SSH_TTY: "remote" })).exit).toBe(2);
  expect((await f.run(["--help"])).exit).toBe(0);
  expect(await readFile(f.registry, "utf8")).toBe(before);
  expect(await f.events()).toBe("");
});

test("settings failure reports repair command while still opening registered vault", async () => {
  const f = await fixture();
  await writeFile(join(f.home, "plugins.json"), "broken");
  const result = await f.run();
  expect(result.exit).toBe(0);
  expect(result.stderr).toContain("WARN: house settings incomplete");
  expect(result.stderr).toContain("--vault");
  expect(await exists(join(f.home, "opened"))).toBe(true);
});

test("concurrent registrations serialize and preserve both new entries", async () => {
  const f = await fixture();
  const other = join(f.home, "another new vault");
  await mkdir(other);
  const results = await Promise.all([f.run(), f.run([other])]);
  expect(results.map((result) => result.exit)).toStrictEqual([0, 0]);
  const reg = await object(f.registry);
  expect(reg).toMatchObject(f.original);
  const paths = Object.values(record(reg["vaults"])).map((value) => {
    const parsed = z.object({ path: z.string() }).safeParse(value);
    return parsed.success ? parsed.data.path : undefined;
  });
  expect(paths).toHaveLength(4);
  expect(paths).toContain(f.target);
  expect(paths).toContain(other);
});

test("a stalled graceful quit times out without touching registry or terminating Obsidian", async () => {
  const f = await fixture();
  await writeFile(join(f.home, "running"), "1");
  await writeFile(join(f.home, "stuck"), "1");
  const before = await readFile(f.registry, "utf8");
  const result = await f.run();
  expect(result.exit).toBe(2);
  expect(result.stderr).toContain("did not quit within 20 seconds");
  expect(await readFile(f.registry, "utf8")).toBe(before);
  expect(await exists(join(f.home, "running"))).toBe(true);
  expect(await f.events()).not.toContain('["kill');
  expect(await f.events()).not.toContain('["open"');
}, 30_000);

async function forgetFixture() {
  const f = await fixture();
  const target = join(f.home, ".obsidian-remote/vaults/host--notes");
  const other = join(f.home, ".obsidian-remote/vaults/host--other");
  for (const [path, id] of [
    [target, "so-selected"],
    [other, "so-other"],
  ]) {
    if (path === undefined || id === undefined) continue;
    await Bun.write(
      join(path, ".obsidian/plugins/remote-ssh/data.json"),
      JSON.stringify({ autoConnectProfileId: id, profiles: [{ id }] }),
    );
    await Bun.write(join(path, "note.md"), id);
  }
  const original = {
    ...f.original,
    vaults: {
      ...f.original.vaults,
      shadow: { path: target, ts: 3 },
      otherShadow: { path: other, ts: 4 },
    },
  };
  await Bun.write(f.registry, JSON.stringify(original));
  // Fixture rip moves the entire directory; no destructive fake and recovery is asserted below.
  await writeFile(
    join(f.home, "bin/rip"),
    `#!${process.execPath}
import { mkdir, rename } from 'node:fs/promises';
const args = process.argv.slice(2);
if (await Bun.file(process.env.HOME+'/rip-fail').exists()) process.exit(9);
await mkdir(args[1], {recursive:true});
await rename(args[3], args[1]+'/recovered-shadow');
`,
    { mode: 0o755 },
  );
  const run = async (remote = false, path = target) => {
    const child = Bun.spawn(
      remote
        ? [process.execPath, join(import.meta.dir, "open-remote.ts")]
        : [
            "zsh",
            "-f",
            "-c",
            'source "$DOTFILES/config/zsh/mac.zsh"; obs --forget "$@"',
            "obs",
            path,
          ],
      {
        env: {
          ...f.env,
          ZDOTDIR: f.home,
          GRAVEYARD: join(f.home, "graveyard"),
        },
        stdin: remote
          ? new Blob([
              JSON.stringify({
                alias: "fixture",
                path: "/notes",
                hostname: "box.invalid",
                port: 22,
                user: "user",
                action: "forget",
              }),
            ])
          : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  };
  return { ...f, target, other, original, runForget: run };
}

test("forget removes exactly one shadow after graceful flush and preserves recoverable contents", async () => {
  const f = await forgetFixture();
  await Bun.write(join(f.home, "running"), "1");
  await Bun.write(join(f.home, "flush"), "1");
  const result = await f.runForget();
  expect(result).toMatchObject({ exit: 0, stderr: "" });
  const expected = record(f.original.vaults);
  delete expected["shadow"];
  expected["cccccccccccccccc"] = {
    path: join(f.home, "other"),
    ts: 3,
    open: true,
  };
  expect(await object(f.registry)).toStrictEqual({
    ...f.original,
    vaults: expected,
  });
  expect(await exists(f.target)).toBe(false);
  expect(
    await readFile(join(f.home, "graveyard/recovered-shadow/note.md"), "utf8"),
  ).toBe("so-selected");
  expect(await readFile(join(f.other, "note.md"), "utf8")).toBe("so-other");
  expect(await f.events()).toContain("osascript");
  expect(await f.events()).not.toContain('["kill');
});

test("remote forget finds auto-connect identity and never creates an unknown shadow", async () => {
  const f = await forgetFixture();
  const { profileId } = await import("#root/open-remote.ts");
  await Bun.write(
    join(f.target, ".obsidian/plugins/remote-ssh/data.json"),
    JSON.stringify({ autoConnectProfileId: profileId("fixture", "/notes") }),
  );
  expect((await f.runForget(true)).exit).toBe(0);
  const before = await readFile(f.registry, "utf8");
  expect((await f.runForget(true)).exit).toBe(2);
  expect(await readFile(f.registry, "utf8")).toBe(before);
  expect(await exists(f.other)).toBe(true);
});

test("unknown, house vault, quit refusal and rip failure preserve registry and vaults", async () => {
  const f = await forgetFixture();
  const before = await readFile(f.registry, "utf8");
  expect((await f.runForget(false, join(f.home, "old"))).exit).toBe(2);
  expect((await f.runForget(true)).exit).toBe(2);
  expect(await f.events()).toBe("");
  await Bun.write(join(f.home, "running"), "1");
  await Bun.write(join(f.home, "refuse"), "1");
  expect((await f.runForget()).stderr).toContain("refused graceful quit");
  expect(await readFile(f.registry, "utf8")).toBe(before);
  await rm(join(f.home, "running"));
  await Bun.write(join(f.home, "rip-fail"), "1");
  expect((await f.runForget()).stderr).toContain("registry restored");
  expect(await object(f.registry)).toStrictEqual(f.original);
  expect(await exists(f.target)).toBe(true);
});

test("forget refuses duplicate identities and registry paths inside the selected shadow", async () => {
  const f = await forgetFixture();
  const original = await readFile(f.registry, "utf8");
  const nested = join(f.target, "nested-vault");
  await mkdir(nested);
  for (const path of [f.target, nested]) {
    await Bun.write(
      f.registry,
      JSON.stringify({
        ...f.original,
        vaults: { ...f.original.vaults, conflict: { path, extra: true } },
      }),
    );
    const before = await readFile(f.registry, "utf8");
    expect((await f.runForget()).exit).toBe(2);
    expect(await readFile(f.registry, "utf8")).toBe(before);
    expect(await exists(f.target)).toBe(true);
  }
  await Bun.write(f.registry, original);
  const { profileId } = await import("#root/open-remote.ts");
  for (const path of [f.target, f.other])
    await Bun.write(
      join(path, ".obsidian/plugins/remote-ssh/data.json"),
      JSON.stringify({ autoConnectProfileId: profileId("fixture", "/notes") }),
    );
  expect((await f.runForget(true)).stderr).toContain("ambiguous");
  expect(await readFile(f.registry, "utf8")).toBe(original);
  expect(await f.events()).toBe("");
});
