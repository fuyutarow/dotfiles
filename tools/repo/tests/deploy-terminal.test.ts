// `mise run deploy` at a terminal: what it starts is seen while it runs, and one Ctrl-C ends all of it.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { HANG_LIMIT_MS } from "@dotfiles/shared/src/hang-limit.ts";

const script = join(REPO_ROOT, "tools/repo/deploy.ts");
const wrapper = join(REPO_ROOT, "tools/repo/tests/support/without-terminal.ts");
const scratch: string[] = [];
const started: number[] = [];

const alive = (pid: number) => Result.try(() => process.kill(pid, 0)).isOk();

afterEach(() => {
  for (const pid of started.splice(0))
    if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});

/** Whether it came to be before the hang limit. */
// The limit only ends a hang; what is waited for is the condition itself.
async function until(
  done: () => boolean,
  tries = HANG_LIMIT_MS / 20,
): Promise<boolean> {
  if (done()) return true;
  if (tries === 0) return false;
  await Bun.sleep(20);
  return until(done, tries - 1);
}

async function executable(path: string, body: string) {
  await standIn(path, body);
}

/** A step that says something, records itself and a child of its own, and then does not end. */
const hangs = (pids: string) =>
  `const own = Bun.spawn(["sleep", "60"]); await Bun.write(${JSON.stringify(pids)}, process.pid + " " + own.pid); console.log("line of the step"); await own.exited;`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "deploy-terminal-"));
  scratch.push(dir);
  return { dir, pids: join(dir, "pids"), mise: join(dir, "mise") };
}

function terminal(argv: string[], env: Record<string, string>) {
  let screen = "";
  const child = Bun.spawn(argv, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    terminal: {
      data: (_terminal, data) => {
        screen += new TextDecoder().decode(data);
      },
    },
  });
  started.push(child.pid);
  const groups = async () =>
    (await Bun.$`ps -o pgid=,tpgid= -p ${child.pid}`.text())
      .trim()
      .split(/\s+/u);
  return {
    child,
    screen: () => screen,
    groups,
    ctrlC: () => child.terminal?.write("\u0003"),
  };
}

const recorded = async (path: string) => {
  const pids = (await Bun.file(path).text()).split(" ").map(Number);
  started.push(...pids);
  return pids;
};

test.each([
  ["check", "line of the step"],
  ["pull", "[deploy] local: line of the step"],
])(
  "a long %s is seen as it runs, and one Ctrl-C leaves nothing of it",
  async (step, shown) => {
    const f = fixture();
    await executable(
      f.mise,
      `#!${process.execPath}\nconst args = process.argv.slice(2);
if (args.includes("check:passed")) process.exit(${step === "check" ? 1 : 0});
if (args[1] === ${JSON.stringify(step)}) { ${hangs(f.pids)} }\n`,
    );
    const t = terminal([process.execPath, script], {
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: "false",
    });
    expect(await until(() => t.screen().includes(shown))).toBe(true);
    const [group, foreground] = await t.groups();
    expect(foreground).toBe(group);
    const pids = await recorded(f.pids);
    t.ctrlC();
    await t.child.exited;
    expect(t.child.signalCode).toBe("SIGINT");
    expect(await until(() => !pids.some((pid) => alive(pid)))).toBe(true);
  },
);

test.each(["sh", "zsh"])(
  "Ctrl-C ends the pull on a host whose login shell is %s",
  async (shell) => {
    const f = fixture();
    await executable(f.mise, `#!${process.execPath}\n`);
    // The far side has no terminal and gets no signal: it only sees its input end.
    const ssh = join(f.dir, "ssh");
    await executable(
      ssh,
      `#!${process.execPath}
const far = Bun.spawn([${JSON.stringify(shell)}, "-c", process.argv.at(-1)], { env: { ...process.env, HOME: ${JSON.stringify(f.dir)}, PATH: ${JSON.stringify(f.dir)} + "/bin:" + process.env.PATH }, stdin: "pipe", stdout: "inherit", stderr: "inherit", detached: true });
for await (const chunk of process.stdin) far.stdin.write(chunk);
`,
    );
    await Bun.$`mkdir -p ${f.dir}/bin ${f.dir}/dotfiles`;
    await executable(
      join(f.dir, "bin/mise"),
      `#!${process.execPath}\n${hangs(f.pids)}\n`,
    );
    await executable(
      join(f.dir, "bin/flock"),
      `#!/bin/sh\nshift 3\nexec "$@"\n`,
    );
    await executable(
      join(f.dir, "bin/setsid"),
      `#!/usr/bin/perl\nuse POSIX (); POSIX::setsid(); exec @ARGV or die;\n`,
    );
    const t = terminal([process.execPath, script], {
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: ssh,
    });
    expect(await until(() => t.screen().includes("line of the step"))).toBe(
      true,
    );
    const pids = await recorded(f.pids);
    t.ctrlC();
    await t.child.exited;
    expect(await until(() => !pids.some((pid) => alive(pid)))).toBe(true);
  },
);

test("two interactive shells of a suite leave the terminal to it", async () => {
  const f = fixture();
  const suite = join(f.dir, "suite.ts");
  writeFileSync(
    suite,
    `const shell = (seconds) => Bun.spawn(["zsh", "-f", "-i", "-c", "sleep " + seconds], { stdin: "ignore" });
const first = shell(0.5); await Bun.sleep(200); const second = shell(0.8);
await Promise.all([first.exited, second.exited]);
console.log("shells ended"); await Bun.sleep(60000);`,
  );
  const t = terminal([process.execPath, wrapper, process.execPath, suite], {});
  expect(await until(() => t.screen().includes("shells ended"))).toBe(true);
  const [group, foreground] = await t.groups();
  expect(foreground).toBe(group);
  t.ctrlC();
  expect(await t.child.exited).toBe(130);
});
