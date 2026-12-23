import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { at, obj, parseJson, strAt } from "@dotfiles/hooks/narrow.ts";
import {
  HOMEBREW_AGX,
  isolatedTestEnv,
  TEST_HOST_PATH,
  TEST_TMPDIR,
  testPathWithStub,
} from "@dotfiles/scripts/tests/support/test-isolation.ts";
const dotfilesRoot = realpathSync(join(REPO_ROOT, "."));
const AGX_CONFIG = join(dotfilesRoot, "agents/agx/agx.toml");
const NO_USE_FOR_FIXTURE = join(
  dotfilesRoot,
  "scripts/tests/fixtures/agx-roster-no-use-for.json",
);
import { runHook } from "#hooks/tests/helpers.ts";

// enforce-dispatch-contract: the Agent, Task and Workflow tools dispatch nothing. Every worker
// starts through the worker tool, so every one of these calls is denied with its entry points and the roster
// table. The roster itself loads strictly: an unknown key — including the retired `enabled`
// switch — rejects the load, and the hook then fails closed.
const HOOK = "enforce-dispatch-contract.ts";
const decisionOf = (stdout: string) => {
  const text = stdout.trim();
  const parsed = text === "" ? undefined : parseJson(stdout);
  if (text !== "") expect(parsed).not.toBeUndefined();
  const output =
    parsed === undefined ? undefined : at(parsed, "hookSpecificOutput");
  return {
    decision: strAt(output, "permissionDecision"),
    reason: strAt(output, "permissionDecisionReason") ?? "",
    output: obj(output),
  };
};
const call = (tool: string, input: Record<string, unknown> = {}) => ({
  tool_name: tool,
  tool_input: { prompt: "x", ...input },
});

const scratch = mkdtempSync(join(TEST_TMPDIR, "dispatch-roster-"));
// Initialize jj's secure per-repository config in the isolated HOME before the hook runs.
const jjSetup = spawnSync(
  "jj",
  [
    "--ignore-working-copy",
    "--at-operation=@",
    "workspace",
    "root",
    "--name",
    "default",
  ],
  {
    cwd: dotfilesRoot,
    env: isolatedTestEnv(scratch, TEST_HOST_PATH),
    encoding: "utf8",
  },
);
expect(jjSetup.status, jjSetup.stderr).toBe(0);
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});
const fixtureBin = join(scratch, "bin");
mkdirSync(fixtureBin);
const fixtureCli = join(fixtureBin, "agx");
const fixtureMise = join(fixtureBin, "mise");
expect(HOMEBREW_AGX, "agx must be installed in Homebrew PATH").toBeDefined();
if (HOMEBREW_AGX === undefined) process.exit(1);
const realCli = HOMEBREW_AGX;
writeFileSync(
  fixtureCli,
  `#!/bin/sh
if [ "$1 $2 $3" != "worker roster --json" ]; then exit 9; fi
case "$DISPATCH_ROSTER_FIXTURE_MODE" in
  failure) printf '%s' 'fixture failure' >&2; exit 7 ;;
  retired-enabled) printf '%s' 'unknown key enabled' >&2; exit 2 ;;
  invalid-json) printf '%s' 'not json'; exit 0 ;;
  invalid-shape) printf '%s' '{}'; exit 0 ;;
  invalid-choice) printf '%s' '{"default":"missing-route","choice":[{"id":"missing-route"}]}'; exit 0 ;;
  no-default) printf '%s' '{"choice":[{"id":"first","route":"codex"},{"id":"second","route":"claude"}]}'; exit 0 ;;
  no-use-for) cat "$DISPATCH_ROSTER_FIXTURE_PATH"; exit 0 ;;
  slow) sleep 2.2; cat "$DISPATCH_ROSTER_FIXTURE_PATH"; exit 0 ;;
  timeout) exec sleep 30 ;;
esac
exec "$DISPATCH_ROSTER_REAL_CLI" "$@"
`,
);
chmodSync(fixtureCli, 0o755);
writeFileSync(
  fixtureMise,
  `#!/bin/sh
if [ "$#" -ne 8 ] || [ "$1" != "-C" ] || [ "$2" != "$DISPATCH_DOTFILES_ROOT" ] || [ "$3 $4 $5 $6 $7" != "exec -- agx worker roster" ] || [ "$8" != "--json" ]; then
  printf '%s\\n' "unexpected mise arguments: $*" >&2
  exit 9
fi
shift 5
exec "$DISPATCH_ROSTER_FIXTURE_CLI" "$@"
`,
);
chmodSync(fixtureMise, 0o755);
const dispatchHook = (
  tool: string,
  input: Record<string, unknown> = {},
  env: Record<string, string> = {},
  cwd?: string,
) =>
  runHook(
    HOOK,
    call(tool, input),
    isolatedTestEnv(scratch, testPathWithStub(fixtureBin), {
      DISPATCH_DOTFILES_ROOT: dotfilesRoot,
      DISPATCH_ROSTER_FIXTURE_CLI: fixtureCli,
      DISPATCH_ROSTER_REAL_CLI: realCli,
      AGX_CONFIG,
      ...env,
    }),
    cwd ?? dotfilesRoot,
    { inheritEnvironment: false },
  );
describe("enforce-dispatch-contract", () => {
  test.each([
    ["Agent", { subagent_type: "sonnet-high" }],
    ["Agent", { subagent_type: "luna-high" }],
    ["Agent", { subagent_type: "Explore" }],
    ["Task", { subagent_type: "general-purpose" }],
    ["Workflow", { script: "export const meta = {}" }],
  ])(
    "%s %o is denied with the agx worker entry points and the roster",
    (tool, input) => {
      const d = decisionOf(dispatchHook(tool, input).stdout);
      expect(d.decision).toBe("deny");
      expect(d.reason).toContain(`the ${tool} tool dispatches nothing`);
      expect(d.reason).toContain(
        "every worker starts with `agx worker run <ticket>` or `agx-worker run <ticket>`",
      );
      expect(d.reason).toContain("agx worker dispatch <ticket>");
      expect(d.reason).toContain("agx-worker dispatch <ticket>");
      expect(d.reason).toContain(
        "systemd-run --user --unit=agt_<slug> --collect -- agx worker dispatch …",
      );
      expect(d.reason).toContain("agx worker run <ticket> --continue <run>");
      expect(d.reason).toContain("agx-worker run <ticket> --continue <run>");
      expect(d.reason).not.toMatch(
        /\bagx (?:run|dispatch|check|ls|judge|stats|roster|doctor|jev)\b/u,
      );
      // The table names candidates of both vendors; the numbers and routes are agx's to change.
      expect(d.reason).toMatch(/^\| `luna-high` \| codex/mu);
      expect(d.reason).toMatch(/^\| `sonnet-high` \| claude/mu);
    },
  );

  test("a roster CLI rejection fails closed", () => {
    const d = decisionOf(
      dispatchHook(
        "Agent",
        {},
        { DISPATCH_ROSTER_FIXTURE_MODE: "retired-enabled" },
      ).stdout,
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("agx worker roster --json");
    expect(d.reason).toContain("enabled");
  });

  test("a roster without default renders every row", () => {
    const result = dispatchHook(
      "Agent",
      {},
      { DISPATCH_ROSTER_FIXTURE_MODE: "no-default" },
    );
    expect(result.code).toBe(0);
    const d = decisionOf(result.stdout);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("Roster (agx worker roster --json):");
    expect(d.reason).toContain("| `first` | codex |");
    expect(d.reason).toContain("| `second` | claude |");
    expect(d.reason).not.toContain("| default |");
  });

  test("missing use_for displays as an en dash and present text is retained", () => {
    const result = dispatchHook(
      "Agent",
      {},
      {
        DISPATCH_ROSTER_FIXTURE_MODE: "no-use-for",
        DISPATCH_ROSTER_FIXTURE_PATH: NO_USE_FOR_FIXTURE,
      },
    );
    expect(result.code).toBe(0);
    const d = decisionOf(result.stdout);
    expect(d.reason).toContain(
      "| `luna-low` | codex | 22 | – | – | $0.10/$0.01/$0.50 | 1x | – |",
    );
    expect(d.reason).toContain(
      "| `sonnet-low` | claude | 36 | – | – | —/—/— | — | fixture use_for text is retained |",
    );
  });

  test("a missing required choice field still fails closed", () => {
    const d = decisionOf(
      dispatchHook(
        "Agent",
        {},
        { DISPATCH_ROSTER_FIXTURE_MODE: "invalid-choice" },
      ).stdout,
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("invalid roster JSON");
    expect(d.reason).toContain("route");
  });

  test("unreadable roster fails closed through the CLI", () => {
    const result = dispatchHook(
      "Task",
      {},
      {
        AGX_CONFIG: join(scratch, "missing.toml"),
      },
    );
    expect(result.code).toBe(0);
    const d = decisionOf(result.stdout);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("agx worker roster --json");
    expect(d.reason).toContain("missing.toml");
  });

  test.each([
    ["failure", "fixture failure"],
    ["invalid-json", "JSON"],
    ["invalid-shape", "invalid roster JSON"],
  ])("%s CLI fails closed and names the command", (name, diagnostic) => {
    const started = performance.now();
    const result = dispatchHook(
      "Workflow",
      {},
      {
        DISPATCH_ROSTER_FIXTURE_MODE: name,
      },
    );
    expect(performance.now() - started).toBeLessThan(4000);
    expect(result.code).toBe(0);
    const d = decisionOf(result.stdout);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("agx worker roster --json");
    expect(d.reason).toContain(diagnostic);
  });

  test("a slow roster still appears in the normal denial", () => {
    const result = dispatchHook(
      "Agent",
      {},
      {
        DISPATCH_ROSTER_FIXTURE_MODE: "slow",
        DISPATCH_ROSTER_FIXTURE_PATH: NO_USE_FOR_FIXTURE,
      },
    );
    const d = decisionOf(result.stdout);
    expect(result.code).toBe(0);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("the Agent tool dispatches nothing");
    expect(d.reason).toContain("| `luna-low` | codex |");
    expect(d.reason).not.toContain("fix it");
  }, 10000);

  test("a hanging roster yields the contract and an unavailable note", () => {
    const result = dispatchHook(
      "Agent",
      {},
      {
        DISPATCH_ROSTER_FIXTURE_MODE: "timeout",
      },
    );
    const d = decisionOf(result.stdout);
    expect(result.code).toBe(0);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("the Agent tool dispatches nothing");
    expect(d.reason).toContain("agx worker dispatch <ticket>");
    expect(d.reason).toContain(
      "Roster unavailable (agx worker roster --json timed out).",
    );
    expect(d.reason).not.toContain("fix it");
    expect(d.reason).not.toContain("| default |");
  }, 10000);

  test("missing command fails closed like an unreadable roster", () => {
    const d = decisionOf(
      runHook(HOOK, call("Agent"), { PATH: join(scratch, "empty-path") })
        .stdout,
    );
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("agx worker roster --json");
    expect(d.reason).toContain("cannot read roster");
  });

  test("missing mise fails closed like an unreadable roster", () => {
    const result = runHook(HOOK, call("Agent"), {
      PATH: join(scratch, "empty-path"),
    });
    expect(result.code).toBe(0);
    const d = decisionOf(result.stdout);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("cannot read roster");
    expect(d.reason).toContain("mise");
  });

  test("the hook has no agents/models import", () => {
    const source = readFileSync(
      join(REPO_ROOT, "agents/claude/hooks", HOOK),
      "utf8",
    );
    expect(source).not.toMatch(/(?:from\s*|import\s*\()["'][^"']*models\//u);
  });

  test("other tools pass untouched", () => {
    expect(
      decisionOf(dispatchHook("Bash", { command: "ls" }).stdout).decision,
    ).toBeUndefined();
  });
});
