import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { decideSearchRoute } from "#src/search-route.ts";

const commands = [
  "cd /home/fuyu/Workspace/firedancer && export PATH=/home/linuxbrew/.linuxbrew/bin:$PATH && mise run leaderboard:view -- --all 2>&1 | grep -F -e '25fc5cf3' | head -14 | cut -c1-300",
  "cat /tmp/claude-1000/-home-fuyu-Workspace-firedancer/kps9-local_fold-1-memory_read-test.log | grep -e TIMING; sed -n '30,50p' /home/fuyu/Workspace/firedancer.ws/ws_kps3-integrate-1029/packages-2611/FireOps.jl/modules/local_fold/1/test/memory_read.jl",
  "f=/home/fuyu/.local/state/agx/runs/69161943-e0ca-43c0-8508-32c77cf5b2d4/design.md; wc -c $f; cat $f | grep -E -e '^#{1,3} '",
  "ls /tmp/claude-1000/-home-fuyu-Workspace-firedancer/ | grep -F -e trial | head",
];

test("recorded filters and project file producers", async () => {
  const root = mkdtempSync(join(tmpdir(), "route-classifier-"));
  const project = join(root, "project");
  const other = join(root, "other");
  for (const path of [project, other]) {
    mkdirSync(join(path, ".cocoindex_code"), { recursive: true });
    writeFileSync(join(path, ".cocoindex_code", "settings.yml"), "x: 1\n");
  }
  const decide = (command: string) =>
    decideSearchRoute({
      payload: { tool_name: "Bash", tool_input: { command }, cwd: project },
    });
  for (const command of commands)
    expect({ command, decision: await decide(command) }).toStrictEqual({
      command,
      decision: undefined,
    });
  for (const path of [join(project, "source.ts"), join(other, "source.ts")]) {
    for (const command of [
      `cat ${path} | grep needle`,
      `f=${path}; wc -c $f; cat $f | grep needle`,
      `printf ok | grep ok; cat ${path} | grep needle`,
    ])
      expect({
        command,
        denied: (await decide(command)) !== undefined,
      }).toStrictEqual({
        command,
        denied: true,
      });
  }
  const prefixed = `cd ${project} && export PATH=/some/bin:$PATH && mise run view 2>&1 | grep -F -e x | head -14 | cut -c1-300`;
  expect(await decide(prefixed)).toBeUndefined();
});

test("a denial names each denied segment and its alternative, not the segments that passed", async () => {
  const root = mkdtempSync(join(tmpdir(), "route-blame-"));
  mkdirSync(join(root, ".cocoindex_code"), { recursive: true });
  writeFileSync(join(root, ".cocoindex_code", "settings.yml"), "x: 1\n");
  writeFileSync(join(root, "a.md"), "one\n");
  writeFileSync(join(root, "b.md"), "two\n");
  // The firedancer-retriever report (2026-12-03): a sed line read beside a file-operand grep.
  const command = `sed -n '1p' ${join(root, "a.md")} | cut -c1-80; grep -n -E 'x|y' ${join(root, "a.md")} ${join(root, "b.md")} | head -8; find ${root} -name '*.md'`;
  const decision = await decideSearchRoute({
    payload: { tool_name: "Bash", tool_input: { command }, cwd: root },
  });
  const reason = decision?.reason ?? "";
  expect(reason).toContain("Denied parts (every other segment passed):");
  expect(reason).toContain(
    "grep reads repository files itself; read a known file with the Read tool",
  );
  expect(reason).toContain("find enumerates repository files; use rr files");
  // The sed read and the pass-through stages are not blamed.
  expect(reason).not.toContain("`sed -n");
  expect(reason).not.toContain("`cut");
});

test("grep over one named file is a read of that file; more files, a directory or recursion is a search", async () => {
  const root = mkdtempSync(join(tmpdir(), "route-one-file-"));
  mkdirSync(join(root, ".cocoindex_code"), { recursive: true });
  writeFileSync(join(root, ".cocoindex_code", "settings.yml"), "x: 1\n");
  writeFileSync(join(root, "schema.ts"), "export const A = 1;\n");
  writeFileSync(join(root, "b.md"), "two\n");
  const decide = async (command: string) =>
    (
      await decideSearchRoute({
        payload: { tool_name: "Bash", tool_input: { command }, cwd: root },
      })
    )?.reason;
  // The 2026-12-04 report: each of these single-file reads was denied.
  for (const command of [
    `grep -c '^ignore' ${join(root, ".cocoindex_code", "settings.yml")}`,
    `grep -n COMMON ${join(root, "schema.ts")} | head -5`,
    "grep -n COMMON schema.ts",
  ])
    expect({ command, reason: await decide(command) }).toStrictEqual({
      command,
      reason: undefined,
    });
  for (const command of [
    `grep -n x ${join(root, "schema.ts")} ${join(root, "b.md")}`,
    `grep -n x ${root}`,
    `grep -rn x ${join(root, "schema.ts")}`,
    `grep -n x ${join(root, "*.ts")}`,
  ])
    expect({
      command,
      denied: (await decide(command)) !== undefined,
    }).toStrictEqual({
      command,
      denied: true,
    });
});
