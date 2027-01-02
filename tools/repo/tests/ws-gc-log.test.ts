import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

const script = join(REPO_ROOT, "tools/repo/ws-gc-log.ts");

test("WS-GC-LOG: jj util gc follows each agx ws store, and a failure in the first repository stops nothing", async () => {
  const home = await mkdtemp(join(tmpdir(), "ws-gc-log-"));
  const first = join(home, "dotfiles");
  const second = join(home, "Workspace/research-record-v3");
  await mkdir(first, { recursive: true });
  await mkdir(second, { recursive: true });
  const calls = join(home, "calls");
  const record = (line: string) =>
    `appendFileSync(${JSON.stringify(calls)}, ${line} + "\\n");`;
  const stubs = {
    mise: `if (process.argv.includes("-V")) process.stdout.write("agx 11.13.1\\n");
else ${record('"agx " + process.argv[process.argv.indexOf("--repo") + 1]')}`,
    jj: `${record('"jj " + process.argv.slice(2).join(" ")')}
if (process.argv[3] === ${JSON.stringify(first)}) {
  process.stderr.write("object store is broken\\n");
  process.exitCode = 3;
}`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    const path = join(home, "bin", name);
    await standIn(
      path,
      `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\n${body}\n`,
    );
  }
  const state = join(home, "state");
  const child = Bun.spawn([process.execPath, script], {
    env: {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: state,
      PATH: join(home, "bin"),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [err, code] = await Promise.all([child.stderr.text(), child.exited]);
  expect(code).toBe(1);
  expect((await Bun.file(calls).text()).trim().split("\n")).toStrictEqual([
    `agx ${first}`,
    `jj -R ${first} util gc`,
    `agx ${second}`,
    `jj -R ${second} util gc`,
  ]);
  const failure = `ws-gc-log: jj util gc in ${first}: jj exited with 3: object store is broken\n`;
  expect(err).toBe(failure);
  const logs = await readdir(join(state, "ws-gc"));
  expect(logs).toHaveLength(1);
  expect(await Bun.file(join(state, "ws-gc", logs.join(""))).text()).toBe(
    failure,
  );
  await rm(home, { recursive: true });
});
