import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@dotfiles/hooks/zod.ts";

const script = join(REPO_ROOT, "agents/codex/codex-config.ts");
const expectedItems = [
  "thread-id",
  "model-with-reasoning",
  "current-dir",
  "run-state",
];
const statusLine = `status_line = [${expectedItems.map((item) => JSON.stringify(item)).join(", ")}]`;

function run(home: string, args: string[] = []) {
  return Bun.spawnSync([process.execPath, script, ...args], {
    env: {
      ...process.env,
      HOME: home,
      CODEX_CONFIG_HOME: home,
      DOTFILES: REPO_ROOT,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, "cache"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("codex:config", () => {
  test("declares the owner-approved native 0.162.1 items in display order", () => {
    const parsed = Bun.TOML.parse(
      readFileSync(
        join(REPO_ROOT, "agents/codex/config.declared.toml"),
        "utf8",
      ),
    );
    expect(parsed).toMatchObject({ tui: { status_line: expectedItems } });
    expect(parsed).toMatchObject({ tui: { fullscreen_transcript: true } });
  });

  test.each([{ args: [] }, { args: ["--check"] }])(
    "unknown status-line item fails before writing: %j",
    ({ args }) => {
      const home = mkdtempSync(join(tmpdir(), "codex-config-unknown-item-"));
      const dotfiles = mkdtempSync(join(tmpdir(), "codex-config-invalid-tui-"));
      mkdirSync(join(home, ".codex"));
      mkdirSync(join(dotfiles, "agents/codex"), { recursive: true });
      const config = join(home, ".codex/config.toml");
      const original = 'model = "keep-me"\n';
      writeFileSync(config, original);
      writeFileSync(
        join(dotfiles, "agents/codex/config.declared.toml"),
        readFileSync(
          join(REPO_ROOT, "agents/codex/config.declared.toml"),
          "utf8",
        ).replace('"thread-id"', '"unknown-status-item"'),
      );
      const result = Bun.spawnSync([process.execPath, script, ...args], {
        env: { ...process.env, HOME: home, DOTFILES: dotfiles },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain("native Codex 0.162.1 items");
      expect(readFileSync(config, "utf8")).toBe(original);
    },
  );

  test.each(["approval_policy", "approvals_reviewer"])(
    "--check detects drift in %s alone without writing",
    (key) => {
      const home = mkdtempSync(join(tmpdir(), "codex-config-approval-check-"));
      mkdirSync(join(home, ".codex"));
      const declared = readFileSync(
        join(REPO_ROOT, "agents/codex/config.declared.toml"),
        "utf8",
      );
      const stale = declared.replace(
        new RegExp(`${key} = "[^"]+"`, "u"),
        `${key} = "stale"`,
      );
      const path = join(home, ".codex/config.toml");
      writeFileSync(path, stale);
      const result = run(home, ["--check"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(`${key}=stale`);
      expect(readFileSync(path, "utf8")).toBe(stale);
    },
  );

  test.each([
    "",
    "approval_policy = \"never\"\napprovals_reviewer = 'user' # reviewer\n",
  ])(
    "converges approvals, preserves Codex-owned settings, and is idempotent: %s",
    (approvals) => {
      const home = mkdtempSync(join(tmpdir(), "codex-config-approvals-"));
      mkdirSync(join(home, ".codex"));
      const path = join(home, ".codex/config.toml");
      const owned =
        'model = "owner-model" # keep\nsandbox_mode = "read-only"\n\n[profiles.custom]\napproval_policy = "never"\napprovals_reviewer = "user"\n\n[projects."/owner/project"]\ntrust_level = "trusted"\n';
      writeFileSync(path, approvals + owned);
      expect(run(home).exitCode).toBe(0);
      const converged = readFileSync(path, "utf8");
      expect(Bun.TOML.parse(converged)).toMatchObject({
        approval_policy: "never",
        approvals_reviewer: "auto_review",
        sandbox_mode: "read-only",
      });
      expect(converged).toContain(
        'model = "owner-model" # keep\nsandbox_mode = "read-only"',
      );
      expect(converged).toContain(
        owned.slice(owned.indexOf("[profiles.custom]")),
      );
      expect(
        converged.includes('approvals_reviewer = "auto_review" # reviewer'),
      ).toBe(approvals.length > 0);
      const second = run(home);
      expect(second.exitCode).toBe(0);
      expect(second.stdout.toString() + second.stderr.toString()).toBe("");
      expect(readFileSync(path, "utf8")).toBe(converged);
      expect(run(home, ["--check"]).exitCode).toBe(0);
    },
  );

  test("--check exits 1 for drift without writing", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-check-"));
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex/config.toml"),
      "model_context_window = 1\n",
    );
    const result = run(home, ["--check"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("codex:config: drift");
  });

  test("--check exits 0 when converged and prints nothing", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-check-"));
    mkdirSync(join(home, ".codex"));
    // The values match agents/codex/config.declared.toml.
    writeFileSync(
      join(home, ".codex/config.toml"),
      `approval_policy = "never"\napprovals_reviewer = "auto_review"\nmodel_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\n[sandbox_workspace_write]\nnetwork_access = true\n\n# codex-dotfiles-mcp-managed: deepwiki, exa, reason-network\n\n[mcp_servers.deepwiki]\nurl = "https://mcp.deepwiki.com/mcp"\n\n[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"\n\n[mcp_servers.reason-network]\ncommand = "reason-network"\nargs = ["mcp"]\nenv = { "REASON_NETWORK_AGENT" = "codex" }\ntool_timeout_sec = 660\ndefault_tools_approval_mode = "approve"\n\n[tui]\nfullscreen_transcript = true\n${statusLine}\n`,
    );
    const result = run(home, ["--check"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  });

  test("declares reason-network's Codex-only MCP keys and approves no other server", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-reason-network-"));
    mkdirSync(join(home, ".codex"));
    const path = join(home, ".codex/config.toml");
    writeFileSync(path, 'model = "owner-model"\n');
    expect(run(home).exitCode).toBe(0);
    const parsed = z
      .object({
        mcp_servers: z.record(z.string(), z.record(z.string(), z.unknown())),
      })
      .safeParse(Bun.TOML.parse(readFileSync(path, "utf8")));
    expect(parsed.success).toBe(true);
    const servers = parsed.success ? parsed.data.mcp_servers : {};
    expect(servers["reason-network"]).toStrictEqual({
      command: "reason-network",
      args: ["mcp"],
      env: { REASON_NETWORK_AGENT: "codex" },
      tool_timeout_sec: 660,
      default_tools_approval_mode: "approve",
    });
    for (const [name, server] of Object.entries(servers)) {
      if (name === "reason-network") continue;
      expect(server).not.toHaveProperty("default_tools_approval_mode");
      expect(server).not.toHaveProperty("tool_timeout_sec");
    }
    expect(run(home, ["--check"]).exitCode).toBe(0);
    // Dropping the approve mode is drift, and the next run restores it.
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        'default_tools_approval_mode = "approve"\n',
        "",
      ),
    );
    const stale = run(home, ["--check"]);
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toContain(
      "mcp_servers.reason-network differs",
    );
    expect(run(home).exitCode).toBe(0);
    expect(run(home, ["--check"]).exitCode).toBe(0);
  });

  test("an overlay naming a server that .mcp.json does not declare is a bad declaration", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-overlay-home-"));
    const dotfiles = mkdtempSync(join(tmpdir(), "codex-config-overlay-"));
    mkdirSync(join(dotfiles, "agents/codex"), { recursive: true });
    writeFileSync(
      join(dotfiles, "agents/codex/config.declared.toml"),
      readFileSync(
        join(REPO_ROOT, "agents/codex/config.declared.toml"),
        "utf8",
      ).replaceAll("mcp_servers.reason-network", "mcp_servers.ghost"),
    );
    writeFileSync(
      join(dotfiles, ".mcp.json"),
      readFileSync(join(REPO_ROOT, ".mcp.json")),
    );
    const result = Bun.spawnSync([process.execPath, script, "--check"], {
      env: { ...process.env, HOME: home, DOTFILES: dotfiles },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain(
      "mcp_servers.ghost is not declared in .mcp.json",
    );
  });

  test("--check reports tui.status_line drift when [tui] is absent", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-tui-check-"));
    mkdirSync(join(home, ".codex"));
    const path = join(home, ".codex/config.toml");
    writeFileSync(
      path,
      'approval_policy = "never"\napprovals_reviewer = "auto_review"\nmodel_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\n[sandbox_workspace_write]\nnetwork_access = true\n',
    );
    const result = run(home, ["--check"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("tui.status_line=null");
    expect(readFileSync(path, "utf8")).not.toContain("[tui]");
  });

  test("converges [tui] status_line, keeps other tui keys, and then checks clean", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-tui-write-"));
    mkdirSync(join(home, ".codex"));
    const path = join(home, ".codex/config.toml");
    writeFileSync(
      path,
      'approval_policy = "never"\napprovals_reviewer = "auto_review"\nmodel_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\n[sandbox_workspace_write]\nnetwork_access = true\n[tui]\nanimations = true\nstatus_line = ["git-branch", "five-hour-limit"]\n',
    );
    const written = run(home);
    expect(written.exitCode).toBe(0);
    expect(written.stdout.toString()).toContain("codex:config: updated");
    expect(readFileSync(path, "utf8")).toContain(
      `[tui]\nanimations = true\nfullscreen_transcript = true\n${statusLine}\n`,
    );
    expect(run(home, ["--check"]).exitCode).toBe(0);
  });

  test("--check exits 2 for a bad declaration", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-check-"));
    const dotfiles = mkdtempSync(join(tmpdir(), "codex-config-declaration-"));
    mkdirSync(join(dotfiles, "agents/codex"), { recursive: true });
    writeFileSync(
      join(dotfiles, "agents/codex/config.declared.toml"),
      "invalid = true\n",
    );
    const result = Bun.spawnSync([process.execPath, script, "--check"], {
      env: {
        ...process.env,
        HOME: home,
        DOTFILES: dotfiles,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, "cache"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("Codex declaration requires");
  });

  test("replaces a stale server with HTTP, removes a retired one, preserves a user server, and is idempotent", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-config-mcp-"));
    mkdirSync(join(home, ".codex"));
    const config = join(home, ".codex/config.toml");
    writeFileSync(
      config,
      'model_context_window = 1000000\nmodel_auto_compact_token_limit = 500000\n[sandbox_workspace_write]\nnetwork_access = true\n\n# codex-dotfiles-mcp-managed: context7, exa\n[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n\n[mcp_servers.exa]\ncommand = "bunx"\nargs = ["-y", "@upstash/context7-mcp"]\n\n[mcp_servers.user-added]\ncommand = "keep-me"\n',
    );
    expect(run(home).exitCode).toBe(0);
    const first = readFileSync(config, "utf8");
    expect(first).toContain(
      '[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"',
    );
    expect(first).not.toContain("@upstash/context7-mcp");
    expect(first).not.toContain("[mcp_servers.context7]");
    expect(first).toContain('[mcp_servers.user-added]\ncommand = "keep-me"');
    expect(run(home).exitCode).toBe(0);
    const second = readFileSync(config, "utf8");
    expect(second).toBe(first);
  });
});
