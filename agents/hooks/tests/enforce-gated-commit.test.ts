import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { bareCommitVerb } from "#root/enforce-gated-commit.ts";
import { decisionOf, runHook, tempDir } from "#tests/helpers.ts";

const HOOK = "enforce-gated-commit.ts";

function repo(gated: boolean): string {
  const root = tempDir("gated-commit-");
  mkdirSync(join(root, "src"));
  writeFileSync(
    join(root, "mise.toml"),
    gated
      ? '[tasks.commit]\nrun = "bun x.ts"\n'
      : '[tasks.check]\nrun = "true"\n',
  );
  return root;
}
const bash = (command: string, cwd: string) =>
  decisionOf(
    runHook(HOOK, { tool_name: "Bash", tool_input: { command }, cwd }).stdout,
  );

describe("enforce-gated-commit", () => {
  test("the segment parser finds bare commit verbs and nothing else", () => {
    expect(bareCommitVerb("jj commit -m x")).toBe("commit");
    expect(bareCommitVerb("cd a && jj --ignore-working-copy squash")).toBe(
      "squash",
    );
    expect(bareCommitVerb("command jj split")).toBe("split");
    expect(bareCommitVerb("jj log -r @-")).toBeUndefined();
    expect(bareCommitVerb("mise run commit -- -m x")).toBeUndefined();
    expect(bareCommitVerb("jj bookmark set main -r @-")).toBeUndefined();
  });
  test("a commit task in an included task file gates the repo too", () => {
    const root = repo(false);
    mkdirSync(join(root, "mise/tasks"), { recursive: true });
    writeFileSync(
      join(root, "mise.toml"),
      '[task_config]\nincludes = ["mise/tasks"]\n',
    );
    writeFileSync(
      join(root, "mise/tasks/jj.toml"),
      '[commit]\nrun = "bun x.ts"\n',
    );
    expect(bash("jj commit -m x", root)?.permissionDecision).toBe("deny");
  });
  test("bare jj commit is denied inside a gated repo, also from a subdirectory", () => {
    const root = repo(true);
    expect(bash("jj commit -m x", root)?.permissionDecision).toBe("deny");
    expect(bash("jj commit -m x", join(root, "src"))?.permissionDecision).toBe(
      "deny",
    );
  });
  test("where the push checks, one's own commits may be reworked but not recorded unsigned", () => {
    const root = repo(true);
    expect(bash("jj squash", root)?.permissionDecision).toBe("deny");
    writeFileSync(
      join(root, "mise.toml"),
      '[tasks.commit]\nrun = "bun x.ts"\n[tasks."push:check"]\nrun = "true"\n',
    );
    expect(bash("jj squash", root)).toBeNull();
    expect(bash("jj split a.ts", root)).toBeNull();
    expect(bash("jj commit -m x", root)?.permissionDecision).toBe("deny");
  });
  test("the gated commit and read-only jj pass inside a gated repo", () => {
    const root = repo(true);
    expect(bash("mise run commit -- -m x -- a.ts", root)).toBeNull();
    expect(bash("jj log -r @", root)).toBeNull();
  });
  test("bare jj commit passes in a repo without a gated commit task", () => {
    expect(bash("jj commit records/a.md -m x", repo(false))).toBeNull();
  });
  test("a cd into a gated repo is followed", () => {
    const gated = repo(true);
    expect(
      bash(`cd ${gated} && jj commit -m x`, repo(false))?.permissionDecision,
    ).toBe("deny");
  });
  test("a cd out of a gated repo into one without the gate is judged where the commit runs", () => {
    const plain = repo(false);
    expect(
      bash(`cd ${plain} && jj commit records/a.md -m x`, repo(true)),
    ).toBeNull();
  });
  test("a heredoc body or a quoted word that mentions jj commit is data, not a commit", () => {
    const root = repo(true);
    expect(bash("cat > t.ts <<'EOF'\njj commit -m x\nEOF", root)).toBeNull();
    expect(bash("echo 'jj commit -m x'", root)).toBeNull();
  });
});

test("a folder that cannot be looked into is not taken as holding no mise.toml", () => {
  const root = repo(true);
  chmodSync(join(root, "src"), 0o000);
  const decision = bash("jj commit -m x", join(root, "src"));
  chmodSync(join(root, "src"), 0o700);
  expect(decision?.permissionDecision).toBe("deny");
});
