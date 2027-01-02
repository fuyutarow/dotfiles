// What a stand-in promises: it behaves as an executable script of the same text would.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "#src/stand-in.ts";

const made: string[] = [];
afterAll(async () => {
  await Promise.all(made.map((at) => rm(at, { recursive: true, force: true })));
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "stand-in-"));
  made.push(dir);
  return dir;
}

async function run(
  command: string[],
  options: { stdin?: string; env?: Record<string, string> } = {},
) {
  const child = Bun.spawn(command, {
    stdin: new Blob([options.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
    env: options.env ?? process.env,
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { out, err, code, pid: child.pid };
}

describe("a stand-in behaves as a script of the same text", () => {
  test("arguments with spaces and pattern characters, stdin and the exit code", async () => {
    const program = join(await scratch(), "deeper", "program");
    await standIn(
      program,
      `#!/bin/sh\nfor a in "$@"; do printf '[%s]' "$a"; done\ncat\nexit 7\n`,
    );
    const said = await run([program, "a b", "*", "", "--x"], {
      stdin: "from stdin",
    });
    expect(said.out).toBe("[a b][*][][--x]from stdin");
    expect(said.code, said.err).toBe(7);
  });

  test("the program has the pid of the spawned process, and its signals", async () => {
    const program = join(await scratch(), "program");
    await standIn(program, "#!/bin/sh\necho $$\nkill -TERM $$\necho alive\n");
    const said = await run([program]);
    expect(said.out).toBe(`${said.pid}\n`);
    expect(said.code).toBe(143);
  });

  test("found through PATH, and started with an empty PATH", async () => {
    const dir = await scratch();
    await standIn(join(dir, "stand-in-probe"), "echo found\n");
    const through = await run(["/usr/bin/env", "stand-in-probe"], {
      env: { PATH: dir },
    });
    expect(through.out, through.err).toBe("found\n");
    const bare = await run([join(dir, "stand-in-probe")], {
      env: { PATH: "" },
    });
    expect(bare.out, bare.err).toBe("found\n");
  });

  test("the interpreter and its arguments come from the first line", async () => {
    const dir = await scratch();
    const strict = join(dir, "strict");
    await standIn(strict, "#!/bin/sh -e\nfalse\necho went on\n");
    expect(await run([strict])).toMatchObject({ out: "", code: 1 });
    const split = join(dir, "split");
    await standIn(split, "#!/usr/bin/env -S bash -u\necho $BASH_VERSINFO\n");
    const said = await run([split]);
    expect(said.code, said.err).toBe(0);
    expect(said.out).toMatch(/^\d+\n$/u);
  });

  test.each(["#!/usr/bin/env bun", `#!${process.execPath}`])(
    "a bun program: %s",
    async (shebang) => {
      const program = join(await scratch(), "program");
      await standIn(
        program,
        `${shebang}\nimport { basename } from "node:path";\nconst said: string = await Bun.stdin.text();\nconsole.log(JSON.stringify([process.argv.slice(2), said, basename(import.meta.path), process.pid]));\nprocess.exit(3);\n`,
      );
      const said = await run([program, "a b", "--flag"], { stdin: "in" });
      expect(said.out, said.err).toBe(
        `${JSON.stringify([["a b", "--flag"], "in", "program.body", said.pid])}\n`,
      );
      expect(said.code).toBe(3);
    },
  );

  test("a second call replaces the program", async () => {
    const program = join(await scratch(), "program");
    await standIn(program, "echo first\n");
    expect((await run([program])).out).toBe("first\n");
    await standIn(program, "echo second\n");
    expect((await run([program])).out).toBe("second\n");
  });
});
