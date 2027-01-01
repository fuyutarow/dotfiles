// Bring the declared AI CLIs that are absent or do not run; `mise run up` updates the present ones. Claude remains on its native self-updating channel;
// macOS and ordinary Linux retain Codex's standalone installer, while WSL uses mise.toml for
// plain `codex` and also deploys its explicit Desktop `codex.exe` launcher.
//
// Usage: bun tools/repo/install-ai-clis.ts [--dry-run] [--dotfiles <path>]
// Exit: 0 all selected installers succeeded · 1 an installer failed · 2 invalid input/runtime.

import { homedir } from "node:os";
import { join } from "node:path";
import { cli } from "cleye";
import {
  declaredProvider,
  hostKind,
  type HostKind,
} from "@dotfiles/codex/runtime.ts";
import { entry } from "@dotfiles/shared/src/entry.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

/** No installer was chosen, so none ran. */
class InstallersUnchosen extends TaggedError("InstallersUnchosen")<{
  message: string;
}> {}

const refuse = (message: string) =>
  Result.err(new InstallersUnchosen({ message }));

type Installer = {
  label: string;
  command: string;
  args: string[];
  /** The command that the installer brings. A step without one runs every time. */
  brings?: string;
};

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** Pure selection seam: only WSL replaces the standalone installer with its declared Brew formula. */
export function installPlan(dotfiles: string, kind: HostKind): Installer[] {
  const claude: Installer = {
    label: "Claude Code (native self-updating)",
    command: "sh",
    args: ["-c", "curl -fsSL https://claude.ai/install.sh | bash"],
    brings: "claude",
  };
  if (kind === "wsl") {
    return [
      claude,
      {
        label: "Codex (WSL desktop launcher)",
        command: process.execPath,
        args: [join(dotfiles, "agents/codex/codex-runtime.ts")],
      },
    ];
  }
  return [
    claude,
    {
      label: "Codex (standalone self-updating)",
      command: "sh",
      args: ["-c", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"],
      brings: "codex",
    },
  ];
}

async function runs(command: string): Promise<boolean> {
  const path = Bun.which(command);
  if (path === null) return false;
  const child = Bun.spawn([path, "--version"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    signal: AbortSignal.timeout(60_000),
  });
  return (await child.exited) === 0;
}

async function runInstaller(installer: Installer): Promise<number> {
  const signal = AbortSignal.timeout(10 * 60_000);
  const child = Bun.spawn([installer.command, ...installer.args], {
    // The Codex installer asks on /dev/tty, which a closed stdin does not stop.
    stdin: "ignore",
    env: { ...process.env, CODEX_NON_INTERACTIVE: "1" },
    stdout: "inherit",
    stderr: "inherit",
    signal,
  });
  const code = await child.exited;
  if (signal.aborted) {
    process.stderr.write(`${installer.label} timed out after 10 minutes\n`);
    return 1;
  }
  return code;
}

async function main(): Promise<Result<number, InstallersUnchosen>> {
  const parsed = cli({
    name: "install-ai-clis.ts",
    strictFlags: true,

    parameters: [],
    help: { description: "Install the declared native AI CLI providers." },
    flags: {
      dryRun: { type: Boolean, default: false },
      dotfiles: { type: String },
    },
  });
  if (parsed._.length > 0)
    return refuse("This command does not take positional arguments");
  if (parsed.flags.dotfiles === "")
    return refuse("--dotfiles requires a value");

  const dotfiles =
    parsed.flags.dotfiles ??
    process.env["DOTFILES"] ??
    join(homedir(), "dotfiles");
  const provider = await declaredProvider(dotfiles, hostKind());
  if (provider.isErr())
    return refuse(`invalid runtime declaration: ${provider.error.message}`);
  const kind = hostKind();
  if (kind === "wsl" && provider.value !== "standalone")
    return refuse(
      `WSL requires the standalone plain Codex provider, got ${provider.value}`,
    );
  const installers = installPlan(dotfiles, kind);
  for (const installer of installers) {
    if (installer.brings !== undefined && (await runs(installer.brings))) {
      print(
        `present: ${installer.label}; nothing installed (\`mise run up\` updates it)`,
      );
      continue;
    }
    if (parsed.flags.dryRun) {
      print(
        `[dry-run] ${installer.label}: ${installer.command} ${installer.args.join(" ")}`,
      );
      continue;
    }
    print(`installing: ${installer.label}`);
    if ((await runInstaller(installer)) !== 0) return Result.ok(1);
  }
  return Result.ok(0);
}

if (import.meta.main) await entry(main);
