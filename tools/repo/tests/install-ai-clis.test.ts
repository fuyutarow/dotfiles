// Fixtures for tools/repo/install-ai-clis.ts. These never invoke a vendor installer: they
// inspect the plan, and run the script on a PATH of stub commands.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { hostKind } from "@dotfiles/codex/runtime.ts";
import { installPlan } from "#root/install-ai-clis.ts";

const SCRIPT = join(REPO_ROOT, "tools/repo", "install-ai-clis.ts");

describe("install-ai-clis provider selection", () => {
  test("WSL deploys its explicit desktop launcher without selecting a Linux vendor installer", () => {
    const plan = installPlan("/fixture/dotfiles", "wsl");

    expect(plan.map((step) => step.label)).toStrictEqual([
      "Claude Code (native self-updating)",
      "Codex (WSL desktop launcher)",
    ]);
    expect(plan[1]).toStrictEqual({
      label: "Codex (WSL desktop launcher)",
      command: process.execPath,
      args: ["/fixture/dotfiles/agents/codex/codex-runtime.ts"],
    });
    expect(plan.flatMap((step) => step.args).join(" ")).not.toContain(
      "chatgpt.com/codex/install.sh",
    );
  });

  test("macOS and ordinary Linux retain the standalone Codex installer", () => {
    expect(installPlan("/fixture/dotfiles", "mac")).toStrictEqual([
      {
        label: "Claude Code (native self-updating)",
        command: "sh",
        args: ["-c", "curl -fsSL https://claude.ai/install.sh | bash"],
        brings: "claude",
      },
      {
        label: "Codex (standalone self-updating)",
        command: "sh",
        args: ["-c", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"],
        brings: "codex",
      },
    ]);
    expect(installPlan("/fixture/dotfiles", "linux")).toHaveLength(2);
  });

  // On WSL the launcher step deploys a file, so the script is run only elsewhere.
  test.skipIf(hostKind() === "wsl")(
    "a CLI that runs starts no installer",
    async () => {
      await using box = await stubs({ claude: "exit 0", codex: "exit 0" });

      for (const flags of [[], ["--dry-run"]]) {
        const { code, output } = box.run(flags);
        expect(code, output).toBe(0);
        expect(output.match(/^present: /gmu)).toHaveLength(2);
      }
      expect(await box.installed()).toBe("");
    },
  );

  test.skipIf(hostKind() === "wsl")(
    "an absent or broken CLI is installed without a question or stdin",
    async () => {
      await using box = await stubs({ codex: "exit 1" });

      const dry = box.run(["--dry-run"]);
      expect(dry.output.match(/^\[dry-run\] /gmu)).toHaveLength(2);
      expect(await box.installed()).toBe("");

      const { code, output } = box.run([]);
      expect(code, output).toBe(0);
      expect(await box.installed()).toBe("1 []\n1 []\n");
    },
  );
});

/** A PATH that holds only the given CLIs and an `sh` that records what an installer would get. */
async function stubs(clis: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "install-ai-clis-"));
  const log = join(dir, "installed");
  const all = {
    ...clis,
    sh: `echo "$CODEX_NON_INTERACTIVE [$(/bin/cat)]" >> "${log}"`,
  };
  for (const [name, body] of Object.entries(all)) {
    await standIn(join(dir, name), `#!/bin/sh\n${body}\n`);
  }
  return {
    run(flags: string[]) {
      const proc = Bun.spawnSync(
        [process.execPath, SCRIPT, ...flags, "--dotfiles", REPO_ROOT],
        {
          env: { ...process.env, PATH: dir, HOME: dir },
          stdin: Buffer.from("y\n"),
        },
      );
      return {
        code: proc.exitCode,
        output: proc.stdout.toString() + proc.stderr.toString(),
      };
    },
    installed: async () =>
      (await Bun.file(log).exists()) ? Bun.file(log).text() : "",
    [Symbol.asyncDispose]: () => rm(dir, { recursive: true, force: true }),
  };
}
