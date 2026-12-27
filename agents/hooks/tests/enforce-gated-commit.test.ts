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

function pushes(tasks: string): string {
  const root = tempDir("gated-push-");
  writeFileSync(join(root, "mise.toml"), tasks);
  return root;
}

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
  test("a task written as its command alone, or as a list of commands, is read", () => {
    const root = pushes(
      '[tasks]\ncommit = "bun x.ts"\npush = ["bun a.ts", "bun b.ts"]\n',
    );
    for (const command of ["jj commit -m x", "jj git push"])
      expect(bash(command, root)?.permissionDecisionReason).toContain(
        "Use the task",
      );
    expect(bash("jj log", root)).toBeNull();
  });
  test.each(["commit -m x", "squash", "split a.ts b.ts"])(
    "jj %s is judged in the repository that -R names, wherever it stands",
    (words) => {
      const [gated, plain] = [repo(true), repo(false)];
      for (const command of [
        (at: string) => `jj -R ${at} ${words}`,
        (at: string) => `jj ${words} -R ${at}`,
      ]) {
        expect(bash(command(gated), plain)?.permissionDecision).toBe("deny");
        expect(bash(command(plain), gated)).toBeNull();
      }
    },
  );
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
  describe("jj git push", () => {
    const withTask = pushes('[tasks.push]\nrun = "bun push.ts"\n');
    const without = pushes('[tasks.check]\nrun = "true"\n');
    const forms = [
      "jj git push",
      "jj --no-pager git push --deleted",
      "jj --config 'git.private-commits=none()' git push --allow-private x",
      "jj --at-op=@- git --color never push -b alpha",
      "command jj git push",
      "env JJ_USER=x jj git push",
      "mise exec -- jj git push",
    ];
    test.each(forms)(
      "%s is denied where a push task is, and passes elsewhere",
      (form) => {
        const denied = bash(form, withTask);
        expect(denied?.permissionDecision).toBe("deny");
        expect(denied?.permissionDecisionReason).toContain("mise run push");
        expect(bash(form, without)).toBeNull();
      },
    );
    test("the repository that -R or cd names is the one that is judged", () => {
      for (const flag of [
        `-R ${withTask}`,
        `-R${withTask}`,
        `--repository=${withTask}`,
      ])
        expect(bash(`jj ${flag} git push`, without)?.permissionDecision).toBe(
          "deny",
        );
      expect(
        bash(`cd ${withTask} && jj git push`, without)?.permissionDecision,
      ).toBe("deny");
      expect(bash(`jj -R ${without} git push`, withTask)).toBeNull();
    });
    test.each([
      "jj git push --help",
      "mise run push",
      "jj git fetch",
      "jj log -r 'git push'",
      "echo 'jj git push'",
      "cat > t.sh <<'EOF'\njj git push\nEOF",
    ])("%s passes", (form) => {
      expect(bash(form, withTask)).toBeNull();
    });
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
