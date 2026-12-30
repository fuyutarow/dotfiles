import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryShortage } from "#src/memory.ts";

const GIB = 2 ** 30;
const kb = (gib: number): number => Math.round((gib * GIB) / 1024);

/** A machine of 55 GiB with a compiler of 12, a server of 3 and a small shell. */
async function machine(availableGib: number) {
  const root = await mkdtemp(join(tmpdir(), "memory-"));
  const at = { proc: join(root, "proc"), sessions: join(root, "sessions") };
  await Bun.write(
    join(at.proc, "meminfo"),
    `MemTotal:       ${kb(55)} kB\nMemFree: 1 kB\nMemAvailable:   ${kb(availableGib)} kB\n`,
  );
  const programs = [
    ["10", "tsc", 12, "PATH=/bin\0CLAUDE_CODE_SESSION_ID=one\0"],
    ["11", "server", 3, "CLAUDE_CODE_SESSION_ID=two\0"],
    ["12", "zsh", 0.01, "CLAUDE_CODE_SESSION_ID=two\0"],
    ["13", "daemon", 2, ""],
  ] as const;
  for (const [pid, name, gib, environ] of programs) {
    const pages = Math.round((gib * GIB) / 4096);
    await Bun.write(join(at.proc, pid, "statm"), `99 ${pages} 1 1 0 1 0\n`);
    await Bun.write(join(at.proc, pid, "comm"), `${name}\n`);
    await Bun.write(join(at.proc, pid, "environ"), environ);
  }
  await Bun.write(
    join(at.sessions, "7.json"),
    '{ "sessionId": "two", "name": "other-dev" }',
  );
  return {
    at,
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

test("while the memory runs out, the largest programs are named with the session that started them", async () => {
  await using short = await machine(4.9);
  const said = await memoryShortage("one", short.at);
  expect(said).toContain("only 4.9 GiB of 55.0 GiB");
  expect(said).toContain("tsc 12.0 GiB (pid 10, started by THIS session");
  expect(said).toContain(
    "server 3.0 GiB (pid 11, started by session other-dev)",
  );
  expect(said).toContain("daemon 2.0 GiB (pid 13, started by no session)");
  expect(said).not.toContain("zsh");
});

test("nothing is said with enough memory, or where there is no /proc", async () => {
  await using enough = await machine(5.6);
  expect(await memoryShortage("one", enough.at)).toBeUndefined();
  expect(
    await memoryShortage("one", { proc: "/absent", sessions: "/absent" }),
  ).toBeUndefined();
});
