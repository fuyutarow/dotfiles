import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { decisionOf, runHook, tempDir } from "#tests/helpers.ts";

const HOOK = "enforce-search-route.ts";

function registerProject(): string {
  const dir = tempDir("search-route-project-");
  mkdirSync(join(dir, ".cocoindex_code"), { recursive: true });
  writeFileSync(
    join(dir, ".cocoindex_code", "settings.yml"),
    "include_patterns: []\n",
  );
  return dir;
}

async function cccPath(): Promise<string> {
  const dir = tempDir("search-route-bin-");
  const path = join(dir, "ccc");
  await standIn(path, "#!/bin/sh\nexit 0\n");
  return dir;
}

const grepPayload = (cwd: string) => ({
  tool_name: "Grep",
  tool_input: { pattern: "needle", path: cwd },
  cwd,
});

const bashPayload = (cwd: string, command: string) => ({
  tool_name: "Bash",
  tool_input: { command },
  cwd,
});

const CCC_BIN = await cccPath();
const withCcc = () => ({
  PATH: `${CCC_BIN}:${process.env["PATH"] ?? ""}`,
});

/** 統治宣言(`rnd.config.json`)を持ち、かつ ccc 登録もされた repo。 */
function governedAndRegistered(): string {
  const dir = registerProject();
  writeFileSync(join(dir, "rnd.config.json"), "{}\n");
  return dir;
}

describe("**統治下では黙って抜ける**(2026-09-01、発注者の裁定)", () => {
  // WHY: この hook は Grep/Bash を deny し、腕を `repo-retrieve.ts`(886 行)へ誘導していた。
  //   その 886 行は統治宣言を持たない repo に在り、統治下の repo の関門からは見えず、
  //   protocol の動詞としても登録されていない。**repo は見えないものを統治できない。**
  //   腕は二つの判定に挟まれて詰まった——統治側はこの deny を解けず、deny が案内する経路は
  //   NO_INDEX を返し続けた。
  //
  //   **一つの行為に、権威ある判定は一つ。**統治を宣言した repo では、その repo の関門が
  //   何を許すかを決める。統治外では従来どおり——この試験の他の 11 件がそれを守る。

  test("統治宣言のある repo では Grep を deny しない", () => {
    const dir = governedAndRegistered();
    expect(
      decisionOf(runHook(HOOK, grepPayload(dir), withCcc()).stdout),
    ).toBeNull();
  });

  test("統治宣言のある repo では生の rg も deny しない", () => {
    const dir = governedAndRegistered();
    expect(
      decisionOf(
        runHook(HOOK, bashPayload(dir, "rg needle"), withCcc()).stdout,
      ),
    ).toBeNull();
  });

  test("**統治宣言が無ければ従来どおり deny**——免除は宣言に紐づく", () => {
    const dir = registerProject(); // rnd.config.json を置かない
    expect(
      decisionOf(runHook(HOOK, bashPayload(dir, "rg needle"), withCcc()).stdout)
        ?.permissionDecision,
    ).toBe("deny");
  });
});

describe("enforce-search-route", () => {
  test("allows only the classified router and non-search ccc operations", () => {
    const project = registerProject();
    for (const command of [
      "repo-retrieve literal --query needle",
      "bun ~/.claude/hooks/repo-retrieve.ts exhaustive --query needle",
      "ccc status",
      "ccc daemon status",
      "ccc doctor",
      "rr index",
      "rr index --plan",
    ]) {
      const result = runHook(HOOK, bashPayload(project, command), withCcc());
      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("");
    }
  });

  test("allows one stream-only grep after a classified route", () => {
    const project = registerProject();
    for (const command of [
      "repo-retrieve literal --query needle | grep -F -- 'wanted line'",
      "repo-retrieve concept --project /tmp/corpus --query needle | rg -- 'wanted'",
      "bun ~/.claude/hooks/repo-retrieve.ts files --glob '*.md' | grep -- 'README'",
    ]) {
      expect(
        decisionOf(
          runHook(HOOK, bashPayload(project, command), withCcc()).stdout,
        ),
      ).toBeNull();
    }
  });

  test("ignores search words in ticket text and heredoc bodies", () => {
    const project = registerProject();
    for (const command of [
      `agx worker run /tmp/ticket.md --sandbox read-only`,
      `agx-worker run /tmp/ticket-with-grep.md`,
      `cat <<'TICKET'\nThe ticket asks to use grep and rg.\nTICKET`,
      `printf '%s' 'grep is mentioned in this ticket'`,
    ]) {
      expect(
        decisionOf(
          runHook(HOOK, bashPayload(project, command), withCcc()).stdout,
        ),
      ).toBeNull();
    }
  });

  test("allows grep and rg stdin filters after non-search producers", () => {
    const project = registerProject();
    for (const command of [
      "rr text 'needle' | grep -F -e X",
      "jj workspace list | awk '{print $1}'",
      "agx worker dispatch /tmp/ticket.md | grep run-123",
      "agx-worker dispatch /tmp/ticket.md 2>&1 | grep -E 'a|b'",
      "agx worker run /tmp/ticket.md --json | jq -r .x | rg -i y | head",
      "journalctl -u service | rg -v x | head",
      "bun test agents/hooks/tests | rg -v 'pass' | head -n 20",
      "jj log --limit 10 | rg -E -v -i 'foo|bar'",
      "printf '%s\\n' a b | grep -e a -e b",
    ]) {
      expect(
        decisionOf(
          runHook(HOOK, bashPayload(project, command), withCcc()).stdout,
        ),
      ).toBeNull();
    }
  });

  test("allows the live PreToolUse reproduction through downstream text stages", () => {
    const project = registerProject();
    for (const command of [
      "agx worker run /tmp/ticket.md --json 2>&1 | grep -e '^VERIFY' -e 'result='",
      "cd /home/fuyu/dotfiles && agx worker dispatch /tmp/ticket.md 2>&1 | grep -e A -e B",
      "agx-worker dispatch /tmp/ticket.md 2>&1 | grep -e A -e B | cut -c1-150",
      "cd /home/fuyu/dotfiles && agx worker run /tmp/ticket.md --json 2>&1 | grep -e '^VERIFY' -e 'result=' | cut -c1-150",
      "rr text x 2>&1 | grep -F -e y | head",
      "agx worker dispatch /tmp/ticket.md | grep x | tail -n 5",
      "agx-worker dispatch /tmp/ticket.md | grep x | sort -r | uniq -c | wc -l",
      "agx worker run /tmp/ticket.md | grep x | tr a-z A-Z",
      "agx worker run /tmp/ticket.md --json | jq -r '.name'",
      "agx worker run /tmp/ticket.md --json | jq --arg key value '.name + $key'",
      "agx worker dispatch /tmp/ticket.md | awk '{print $1}'",
      "agx worker run /tmp/ticket.md | sed -n '1p'",
      "agx worker run /tmp/ticket.md | sed -e '1p' -e '2p'",
    ]) {
      const result = runHook(HOOK, bashPayload(project, command), withCcc());
      expect({ command, decision: decisionOf(result.stdout) }).toStrictEqual({
        command,
        decision: null,
      });
    }
  });

  for (const [action, flag] of [
    ["init", "--help"],
    ["init", "-h"],
    ["index", "--help"],
    ["index", "-h"],
  ]) {
    test(`allows ccc ${action} ${flag} through the live Bash hook`, () => {
      const project = registerProject();
      for (const command of [
        `ccc ${action} ${flag}`,
        `COCOINDEX_CODE_LOG=warn ccc ${action} ${flag}`,
        `env COCOINDEX_CODE_LOG=warn ccc ${action} ${flag}`,
        `/usr/bin/env COCOINDEX_CODE_LOG=warn ccc ${action} ${flag}`,
        `timeout 20s ccc ${action} ${flag}`,
        `uvx ccc ${action} ${flag}`,
        `uvx --from cocoindex-code ccc ${action} ${flag}`,
        `uv run uvx --from cocoindex-code ccc ${action} ${flag}`,
        `python -m cocoindex_code.cli ${action} ${flag}`,
        `sh -c 'ccc ${action} ${flag}'`,
        `bash -c "uvx ccc ${action} ${flag}"`,
      ]) {
        const result = runHook(HOOK, bashPayload(project, command), withCcc());
        expect({
          command,
          code: result.code,
          decision: decisionOf(result.stdout),
        }).toStrictEqual({
          command,
          code: 0,
          decision: null,
        });
      }
    });
  }

  test("denies ccc index entry points through the live Bash hook and directs to rr index", () => {
    const project = registerProject();
    for (const command of [
      "ccc index",
      "ccc init",
      "ccc mcp",
      "ccc init && ccc index",
      "ccc index --help && ccc index",
      "ccc index --help; ccc init",
      "ccc index --help extra",
      "COCOINDEX_CODE_LOG=warn ccc index",
      "env COCOINDEX_CODE_LOG=warn ccc index",
      "/usr/bin/env COCOINDEX_CODE_LOG=warn ccc init",
      "timeout 20s ccc index",
      "uvx ccc index",
      "uvx --from cocoindex-code ccc index",
      "uv run uvx --from cocoindex-code ccc index",
      "python -m cocoindex_code.cli index",
      "python3 -m cocoindex_code",
      "sh -c 'ccc index'",
      'bash -c "uvx ccc index"',
    ]) {
      const result = runHook(HOOK, bashPayload(project, command), withCcc());
      const decision = decisionOf(result.stdout);
      expect({
        command,
        code: result.code,
        decision: decision?.permissionDecision,
        reason: decision?.permissionDecisionReason,
      }).toMatchObject({
        command,
        code: 0,
        decision: "deny",
      });
      expect(decision?.permissionDecisionReason).toContain("rr index");
    }
  });

  test("denies the human-only rr admission override at the agent hook entry point", () => {
    const project = registerProject();
    for (const command of [
      "rr index --accept-plan",
      "rr index --accept-plan=true",
      "repo-retrieve index --accept-plan",
      "env RR_LOG=debug rr index --accept-plan",
      "timeout 20s repo-retrieve index --accept-plan",
      "uv run rr index --accept-plan",
      "bunx rr index --accept-plan",
      "bun ~/.claude/hooks/repo-retrieve.ts index --accept-plan",
      "sh -c 'rr index --accept-plan'",
      'bash -c "env RR_LOG=debug rr index --accept-plan"',
    ]) {
      const result = runHook(HOOK, bashPayload(project, command), withCcc());
      const decision = decisionOf(result.stdout);
      expect({
        command,
        code: result.code,
        decision: decision?.permissionDecision,
      }).toStrictEqual({ command, code: 0, decision: "deny" });
      expect(decision?.permissionDecisionReason).toContain("rr index");
      expect(decision?.permissionDecisionReason).toContain("--accept-plan");
    }
  });

  test("denies raw ccc index even before ccc registration or outside a governed project", () => {
    const cwd = tempDir("search-route-unregistered-index-");
    const result = runHook(HOOK, bashPayload(cwd, "ccc index"), withCcc());
    const decision = decisionOf(result.stdout);
    expect({
      code: result.code,
      decision: decision?.permissionDecision,
    }).toStrictEqual({ code: 0, decision: "deny" });
    expect(decision?.permissionDecisionReason).toContain("rr index");
  });

  test("allows normal runtime and test commands", () => {
    const project = registerProject();
    for (const command of [
      "uv run pytest tests/unit",
      "bun test agents/claude/hooks",
      "node scripts/build.mjs",
      "python scripts/migrate.py",
      'python -c "print(2 + 2)"',
      'python -c "from pathlib import Path; print(Path(\\"package.json\\").read_text())"',
    ]) {
      const result = runHook(HOOK, bashPayload(project, command), withCcc());
      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("");
    }
  });

  test("allows non-search commands that merely mention grep", () => {
    const project = registerProject();
    const result = runHook(
      HOOK,
      bashPayload(project, 'echo "use rg or grep in the documentation"'),
      withCcc(),
    );

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("");
  });

  test("allows raw search outside a registered project", () => {
    const outside = tempDir("search-route-unregistered-");
    const result = runHook(
      HOOK,
      bashPayload(outside, 'rg -n "needle" .'),
      withCcc(),
    );

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("");
  });

  test("allows raw search when ccc is unavailable", () => {
    const project = registerProject();
    const emptyHome = tempDir("search-route-home-");
    const result = runHook(HOOK, grepPayload(project), {
      HOME: emptyHome,
      PATH: "",
    });

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("");
  });

  test("malformed input fails closed", () => {
    const result = runHook(HOOK, "{not json", withCcc());
    const decision = decisionOf(result.stdout);

    expect(result.code).toBe(0);
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("failing closed");
  });
});

const fixture = () => {
  const project = registerProject();
  const outside = tempDir("search-route-outside-");
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src/a.ts"), "needle\n");
  writeFileSync(join(project, "b.ts"), "needle\n");
  symlinkSync(join(project, "src"), join(outside, "linked"));
  const env = withCcc();
  const decide = (command: string, cwd = project) =>
    decisionOf(runHook(HOOK, bashPayload(cwd, command), env).stdout);
  return { project, outside, decide };
};

describe("a search through a repository is refused and nothing else is", () => {
  test("recursive searches from a folder, however the folder is spelled", () => {
    const { project, outside, decide } = fixture();
    for (const command of [
      "rg needle",
      "rg needle src",
      "rg --files",
      "grep -rn needle .",
      "grep -R -e needle src b.ts",
      "git grep needle",
      "git -C src grep needle -- .",
      "find . -name '*.ts'",
      "fd needle",
      "tree src",
      "cd src && rg needle",
      `D=${project}; find $D -type f`,
      `rg needle ${outside}/linked`,
      "grep -rn needle s*",
      "timeout 5 rg needle .",
      "cat b.ts; echo $(find src)",
      "bash -c 'grep -r needle .'",
      "ccc search needle",
      "ccc grep needle",
    ])
      expect({
        command,
        decision: decide(command)?.permissionDecision,
      }).toStrictEqual({ command, decision: "deny" });
    expect(decide(`rg needle ${project}`, outside)?.permissionDecision).toBe(
      "deny",
    );
  });

  test("named files, output filters and paths not known before the run pass", () => {
    const { outside, decide } = fixture();
    for (const command of [
      "grep -n needle b.ts src/a.ts",
      "rg needle b.ts src/a.ts",
      "grep -rn needle b.ts src/*.ts",
      "git grep needle -- b.ts",
      "cat b.ts | grep needle",
      "ls src | grep a | rg a",
      "jj log | rg needle",
      "find . -maxdepth 1 -name '*.ts'",
      "grep -rn needle $UNSET_FOLDER",
      'find "$(mktemp -d)" -type f',
      'cd "$UNSET_FOLDER" && rg needle',
      `rg needle ${outside}`,
      `cd ${outside} && find .`,
      "python3 -c 'import os; os.walk(\".\")'",
      "cat <<'EOF'\nrg needle\nEOF",
      "case x in x) rg needle;; esac",
    ])
      expect({
        command,
        decision: decide(command)?.permissionDecision,
      }).toStrictEqual({
        command,
        decision: undefined,
      });
  });

  test("the refusal names the rr command for what was asked", () => {
    const { decide } = fixture();
    for (const [command, ask] of [
      ["rg -i 'need.le' src", "regex -i 'need.le' --project"],
      ["grep -rnF needle .", "text 'needle' --project"],
      ["find . -name '*.ts'", "files '**/*.ts' --project"],
      ["ccc search needle", "about 'needle' --project"],
    ] as const)
      expect(decide(command)?.permissionDecisionReason).toContain(ask);
  });

  test("Grep and Glob pass only with one file as their target", () => {
    const { project } = fixture();
    const file = join(project, "b.ts");
    for (const [tool_name, tool_input, expected] of [
      ["Grep", { pattern: "needle" }, "deny"],
      ["Grep", { pattern: "needle", path: file }, undefined],
      ["Glob", { pattern: "**/*.ts" }, "deny"],
      ["Glob", { pattern: "b.ts" }, undefined],
    ] as const) {
      const payload = { tool_name, tool_input, cwd: project };
      const result = runHook(HOOK, payload, withCcc());
      expect({
        tool_input,
        decision: decisionOf(result.stdout)?.permissionDecision,
      }).toStrictEqual({ tool_input, decision: expected });
    }
  });
});
