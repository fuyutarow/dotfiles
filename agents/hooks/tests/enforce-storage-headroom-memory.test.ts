// While the memory runs out: a launcher is refused, any other call goes on and is told whose programs hold it.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { decisionOf, runHook, tempDir } from "#tests/helpers.ts";

async function hook(command: string, availableKb: number) {
  const proc = tempDir("memory-hook-");
  await Bun.write(
    join(proc, "meminfo"),
    `MemTotal: 1000000 kB\nMemAvailable: ${availableKb} kB\n`,
  );
  await Bun.write(join(proc, "10/statm"), "9 1048576 1\n");
  await Bun.write(join(proc, "10/comm"), "tsc\n");
  await Bun.write(join(proc, "10/environ"), "CLAUDE_CODE_SESSION_ID=mine\0");
  return runHook(
    "enforce-storage-headroom.ts",
    {
      hook_event_name: "PreToolUse",
      session_id: "mine",
      tool_name: "Bash",
      tool_input: { command },
      cwd: "/tmp",
    },
    { STORAGE_HEADROOM_PROC: proc },
  );
}

test("a launcher is refused and other calls are told", async () => {
  const launcher = await hook("mise run test", 50_000);
  expect(decisionOf(launcher.stdout)?.permissionDecision).toBe("deny");
  expect(launcher.stdout).toContain("started by THIS session");
  for (const command of ["ls", "touch x"]) {
    const other = await hook(command, 50_000);
    expect(decisionOf(other.stdout)?.permissionDecision).not.toBe("deny");
    expect(other.stdout).toContain("tsc 4.0 GiB");
  }
});

test("with enough memory nothing is said", async () => {
  expect((await hook("ls", 500_000)).stdout).toBe("");
});
