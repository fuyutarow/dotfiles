import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import { drift, edit, readLive, type Declared } from "#root/sandbox-network.ts";
import {
  drift as remoteDrift,
  readLive as readDaemon,
} from "#root/remote-control.ts";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync as readRepoFile } from "node:fs";

const statusLine = [
  "thread-id",
  "model-with-reasoning",
  "current-dir",
  "run-state",
];
const statusLineLine = `status_line = [${statusLine.map((item) => `"${item}"`).join(", ")}]`;
const fullscreenTranscriptLine = "fullscreen_transcript = false";
const declared = {
  networkAccess: true,
  modelContextWindow: 1000000,
  modelAutoCompactTokenLimit: 500000,
  approvalPolicy: "on-request",
  approvalsReviewer: "auto_review",
  tuiStatusLine: statusLine,
  tuiFullscreenTranscript: false,
  mcpServers: {},
} satisfies Declared;
const approvals =
  'approval_policy = "on-request"\napprovals_reviewer = "auto_review"\n';

// Tracked files only: other sessions keep working folders (.agents, .agent-state) in the shared checkout.
function trackedFiles(root: string): string[] {
  const listed = Bun.spawnSync(["jj", "file", "list"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(listed.exitCode, listed.stderr.toString()).toBe(0);
  return listed.stdout
    .toString()
    .split("\n")
    .filter((rel) => /\.(?:md|toml|ts|json)$/u.test(rel))
    .map((rel) => join(root, rel));
}

describe("Codex settings convergence", () => {
  test("the old task and executable names are absent from repository text", () => {
    const root = REPO_ROOT;
    const stale = [
      ["codex", "sandbox-network"].join(":"),
      ["codex", "sandbox-network.ts"].join("-"),
    ];
    const hits = trackedFiles(root).flatMap((path) => {
      const body = readRepoFile(path, "utf8");
      return stale
        .filter((name) => body.includes(name))
        .map((name) => `${path}: ${name}`);
    });
    expect(hits).toStrictEqual([]);
  });

  test("inserts missing model settings before tables and preserves other bytes", () => {
    const source =
      '# user comment\nother = "unchanged"\n\n[sandbox_workspace_write]\nnetwork_access = true\n';
    const result = edit(source, declared);
    expect(result).toBe(
      `# user comment\nother = "unchanged"\n\nmodel_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n\n[sandbox_workspace_write]\nnetwork_access = true\n\n[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\n`,
    );
  });

  test("updates wrong values and preserves inline comments", () => {
    const source =
      approvals +
      "model_context_window = 100000\nmodel_auto_compact_token_limit = 900000 # retain\n[sandbox_workspace_write]\nnetwork_access = false\n";
    expect(edit(source, declared)).toBe(
      approvals +
        `model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000 # retain\n[sandbox_workspace_write]\nnetwork_access = true\n\n[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\n`,
    );
  });

  test("a converged file is a byte-identical no-op", () => {
    const source =
      approvals +
      `# leading\nmodel_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\n[sandbox_workspace_write]\nnetwork_access = true # note\n[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\n`;
    expect(edit(source, declared)).toBe(source);
    expect(
      drift(declared, {
        contents: source,
        networkAccess: true,
        modelContextWindow: 1000000,
        modelAutoCompactTokenLimit: 500000,
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        tuiStatusLine: statusLine,
        tuiFullscreenTranscript: false,
        mcpServers: {},
        managedMcpNames: [],
      }),
    ).toStrictEqual([]);
  });

  test("same-named model keys inside tables are not changed", () => {
    const source =
      "[custom]\nmodel_context_window = 123\nmodel_auto_compact_token_limit = 456\n[sandbox_workspace_write]\nnetwork_access = true\n";
    const result = edit(source, declared);
    expect(result).toContain(
      "[custom]\nmodel_context_window = 123\nmodel_auto_compact_token_limit = 456\n",
    );
    expect(result).toContain(
      'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n\n[custom]',
    );
  });

  test("live values are read as TOML top-level keys", async () => {
    const home = mkdtempSync(join(tmpdir(), "codex-settings-"));
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex/config.toml"),
      approvals +
        `model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\n[sandbox_workspace_write]\nnetwork_access = true\n[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\n`,
    );
    const live = (await readLive(home)).unwrap();
    expect(drift(declared, live)).toStrictEqual([]);
    expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toContain(
      "model_context_window",
    );
  });

  test("appends a [tui] table after the sandbox table when the file has none", () => {
    const head =
      'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n[sandbox_workspace_write]\nnetwork_access = true\n';
    expect(edit(head, declared)).toBe(
      `${head}\n[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\n`,
    );
  });

  test("replaces only status_line inside an existing [tui] table", () => {
    const head =
      'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n[sandbox_workspace_write]\nnetwork_access = true\n';
    const source = `${head}[tui]\nanimations = true # keep\nstatus_line = ["git-branch", "five-hour-limit"]\nnotifications = false\n\n[mcp_servers.x]\nenabled = true\n`;
    expect(edit(source, declared)).toBe(
      `${head}[tui]\nanimations = true # keep\n${fullscreenTranscriptLine}\n${statusLineLine}\nnotifications = false\n\n[mcp_servers.x]\nenabled = true\n`,
    );
  });

  test("replaces a multi-line status_line array as one value", () => {
    const head =
      'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n[sandbox_workspace_write]\nnetwork_access = true\n';
    const source = `${head}[tui]\nstatus_line = [\n  "git-branch",\n  "current-dir",\n]\nanimations = true\n`;
    expect(edit(source, declared)).toBe(
      `${head}[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\nanimations = true\n`,
    );
  });

  test.each([true, false])(
    "replaces terminal multi-line status_line arrays and preserves a following table (newline=%s)",
    (trailingNewline) => {
      const head =
        'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n[sandbox_workspace_write]\nnetwork_access = true\n';
      const table = '[mcp_servers.keep]\ncommand = "preserved"';
      const cases = [
        `${head}[tui]\nstatus_line = [\n  "git-branch",\n  "current-dir",\n]`,
        `${head}[tui]\nstatus_line = [\n  "git-branch",\n  "current-dir",\n]\n\n${table}`,
      ];
      for (const body of cases) {
        const source = trailingNewline ? `${body}\n` : body;
        const result = edit(source, declared);
        expect(() => Bun.TOML.parse(result)).not.toThrow();
        expect(result).toContain(
          `${fullscreenTranscriptLine}\n${statusLineLine}`,
        );
        const kept = body.includes(table) ? [table] : [];
        expect(kept.filter((s) => result.includes(s))).toStrictEqual(kept);
        expect(edit(result, declared)).toBe(result);
      }
    },
  );

  test("adds status_line to an existing empty [tui] table", () => {
    const head =
      'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\n[sandbox_workspace_write]\nnetwork_access = true\n';
    expect(edit(`${head}[tui]\n`, declared)).toBe(
      `${head}[tui]\n${fullscreenTranscriptLine}\n${statusLineLine}\n`,
    );
  });

  test("reports status_line drift when the live value differs or is absent", () => {
    const live = {
      contents: null,
      networkAccess: true,
      modelContextWindow: 1000000,
      modelAutoCompactTokenLimit: 500000,
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      tuiStatusLine: null,
      tuiFullscreenTranscript: null,
      mcpServers: {},
      managedMcpNames: [],
    };
    expect(drift(declared, live)).toStrictEqual([
      `tui.status_line=null, declared ${JSON.stringify(statusLine)}`,
      "tui.fullscreen_transcript=null, declared false",
    ]);
    expect(
      drift(declared, { ...live, tuiStatusLine: ["git-branch"] }),
    ).toHaveLength(2);
    expect(
      drift(declared, { ...live, tuiFullscreenTranscript: true }),
    ).toContain("tui.fullscreen_transcript=true, declared false");
  });

  test("replaces a drifted managed HTTP server, keeps user servers, and is idempotent", () => {
    const mcpDeclared = {
      ...declared,
      mcpServers: {
        context7: {
          type: "http" as const,
          url: "https://mcp.context7.com/mcp",
        },
        local: {
          type: "stdio" as const,
          command: "bunx",
          args: ["-y", "local-mcp"],
          env: { TOKEN_ENV: "TOKEN_ENV" },
        },
      },
    };
    const source = `model_context_window = 1000000
model_auto_compact_token_limit = 500000
[sandbox_workspace_write]
network_access = true

# codex-dotfiles-mcp-managed: context7, retired
[mcp_servers.context7]
command = "bunx"
args = ["-y", "@upstash/context7-mcp"]

[mcp_servers.retired]
url = "https://old.example/mcp"

[mcp_servers.user]
command = "user-server"
`;
    const first = edit(source, mcpDeclared);
    expect(first).toContain(
      '[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"',
    );
    expect(first).toContain('[mcp_servers.local]\ncommand = "bunx"');
    expect(first).not.toContain("@upstash/context7-mcp");
    expect(first).not.toContain("[mcp_servers.retired]");
    expect(first).toContain('[mcp_servers.user]\ncommand = "user-server"');
    expect(edit(first, mcpDeclared)).toBe(first);
  });

  test("renders Codex-only table keys after env and compares them as drift", () => {
    const withExtras = {
      ...declared,
      mcpServers: {
        approved: {
          type: "stdio" as const,
          command: "approved-bin",
          args: ["mcp"],
          env: { AGENT: "codex" },
          toolTimeoutSec: 660,
          defaultToolsApprovalMode: "approve",
        },
        plain: { type: "http" as const, url: "https://plain.example/mcp" },
      },
    };
    const result = edit("", withExtras);
    expect(result).toContain(
      '[mcp_servers.approved]\ncommand = "approved-bin"\nargs = ["mcp"]\nenv = { "AGENT" = "codex" }\ntool_timeout_sec = 660\ndefault_tools_approval_mode = "approve"\n\n[mcp_servers.plain]\nurl = "https://plain.example/mcp"\n',
    );
    expect(edit(result, withExtras)).toBe(result);
    expect(Bun.TOML.parse(result)).toMatchObject({
      mcp_servers: { approved: { default_tools_approval_mode: "approve" } },
    });
    expect(result.split("default_tools_approval_mode")).toHaveLength(2);
    const live = {
      contents: result,
      networkAccess: true,
      modelContextWindow: 1000000,
      modelAutoCompactTokenLimit: 500000,
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      tuiStatusLine: statusLine,
      tuiFullscreenTranscript: false,
      mcpServers: {
        approved: {
          type: "stdio" as const,
          command: "approved-bin",
          args: ["mcp"],
          env: { AGENT: "codex" },
          toolTimeoutSec: 660,
        },
        plain: withExtras.mcpServers.plain,
      },
      managedMcpNames: ["approved", "plain"],
    };
    expect(drift(withExtras, live)).toStrictEqual([
      "mcp_servers.approved differs from .mcp.json",
    ]);
  });
});

test("a config that cannot be looked at is not an absent one", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-config-"));
  mkdirSync(join(home, ".codex"), { mode: 0o000 });
  expect((await readLive(home)).isErr()).toBe(true);
});

test("daemon files that cannot be read do not pass as converged", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-daemon-"));
  const dir = join(home, ".codex/app-server-daemon");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), "{}", { mode: 0o200 });
  const live = await readDaemon(home);
  expect(remoteDrift(false, live)).not.toStrictEqual([]);
});
