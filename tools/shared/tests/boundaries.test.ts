import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  entryExists,
  exists,
  fileFailure,
  type FileFailure,
} from "#src/files.ts";
import { run, type ProgramFailure } from "#src/program.ts";
import { Result } from "#src/result.ts";

const tagOf = (
  result: Result<unknown, FileFailure | ProgramFailure>,
): string => (result.isOk() ? "ok" : result.error._tag);
const read = (path: string) =>
  Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
const sh = (script: string, timeoutMs = 10_000) =>
  run(["sh", "-c", script], { timeoutMs });

test("a file that is not there and one that may not be read are different failures", async () => {
  const at = await mkdtemp(join(tmpdir(), "files-"));
  await Bun.write(join(at, "locked"), "x");
  await chmod(join(at, "locked"), 0o000);
  await mkdir(join(at, "folder"));
  expect(tagOf(await read(join(at, "none")))).toBe("FileAbsent");
  expect(tagOf(await read(join(at, "locked/inside")))).toBe("FileAbsent");
  expect(tagOf(await read(join(at, "locked")))).toBe("FileUnusable");
  expect(tagOf(await read(join(at, "folder")))).toBe("FileUnusable");
});

test("only a path with nothing at it does not exist", async () => {
  const at = await mkdtemp(join(tmpdir(), "files-"));
  const loop = join(at, "loop");
  await symlink(loop, loop);
  await symlink(join(at, "none"), join(at, "dangling"));
  expect(await exists(join(at, "none"))).toBe(false);
  expect(await exists(join(at, "dangling"))).toBe(false);
  expect(await entryExists(join(at, "dangling"))).toBe(true);
  // ELOOP: the path cannot be followed, which is not absence.
  expect(await exists(loop)).toBe(true);
  expect(await entryExists(join(loop, "inside"))).toBe(true);
});

test("a program's output, its refusal, its absence and a missing folder are told apart", async () => {
  const fine = await sh("echo out; echo note >&2");
  expect(fine.isOk() && fine.value).toStrictEqual({
    stdout: "out\n",
    stderr: "note\n",
  });
  const refused = await sh("echo half; echo why >&2; exit 3");
  expect(refused.isErr() && refused.error).toMatchObject({
    _tag: "ProgramFailed",
    exitCode: 3,
    stdout: "half\n",
    message: "sh exited with 3: why",
  });
  const killed = await sh("kill -TERM $$");
  expect(killed.isErr() && killed.error).toMatchObject({
    _tag: "ProgramFailed",
    signal: "SIGTERM",
  });
  const absent = await run(["no-such-program-here"], { timeoutMs: 1000 });
  expect(tagOf(absent)).toBe("ProgramAbsent");
  const nowhere = await run(["sh", "-c", "true"], {
    timeoutMs: 1000,
    cwd: "/no/such/folder",
  });
  expect(tagOf(nowhere)).toBe("FileAbsent");
});

test("a program that hangs, or leaves a child holding its output, does not hold its caller", async () => {
  const started = performance.now();
  expect(tagOf(await sh("sleep 30", 300))).toBe("ProgramTimedOut");
  expect(tagOf(await sh("sleep 30 & echo done", 300))).toBe("ProgramTimedOut");
  expect(performance.now() - started).toBeLessThan(10_000);
});

test("a program that met its time limit leaves nothing its caller must wait for", async () => {
  const caller = `import { run } from ${JSON.stringify(`${import.meta.dir}/../src/program.ts`)};
await run(["sh", "-c", "sleep 20 & exec sleep 20"], { timeoutMs: 100 });`;
  const started = performance.now();
  expect(
    (await run([process.execPath, "-e", caller], { timeoutMs: 10_000 })).isOk(),
  ).toBe(true);
  expect(performance.now() - started).toBeLessThan(5000);
});
