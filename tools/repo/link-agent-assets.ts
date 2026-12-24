import { exists, fileFailure, isLink } from "@dotfiles/shared/src/files.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { mkdir, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cli } from "cleye";
import { consola } from "consola";

const USAGE =
  "Usage: bun tools/repo/link-agent-assets.ts [--dry-run] [--dotfiles <path>] [--home <path>]\n";
let failures = 0;

function print(line: string): void {
  consola.info(line);
}

function reportFailure(line: string): void {
  failures += 1;
  consola.error(line);
}

async function linkPath(
  source: string,
  destination: string,
  dryRun: boolean,
): Promise<void> {
  if (!(await exists(source))) {
    print(`skip (missing): ${source}`);
    return;
  }
  const linked = await isLink(destination);
  if (linked.isErr()) {
    reportFailure(`cannot inspect ${destination}: ${linked.error.message}`);
    return;
  }
  if (!linked.value && (await exists(destination))) {
    print(`skip (exists, not symlink): ${destination}`);
    return;
  }
  if (dryRun) {
    print(`[dry-run] would link: ${destination} -> ${source}`);
    return;
  }
  const made = await Result.tryPromise({
    try: async () => {
      await mkdir(dirname(destination), { recursive: true });
      await rm(destination, { force: true });
      await symlink(source, destination);
    },
    catch: fileFailure(destination),
  });
  if (made.isErr())
    reportFailure(`cannot link ${destination}: ${made.error.message}`);
  else print(`linked: ${destination} -> ${source}`);
}

async function activatePostMergeHook(
  dotfiles: string,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    print(`[dry-run] would set core.hooksPath for ${dotfiles}`);
    return;
  }
  const child = Bun.spawn(
    ["git", "-C", dotfiles, "config", "core.hooksPath", ".githooks"],
    {
      stdout: "ignore",
      stderr: "ignore",
      timeout: 5_000,
    },
  );
  await child.exited;
}

async function main(): Promise<void> {
  const parsed = cli({
    name: "link-agent-assets.ts",
    strictFlags: true,

    parameters: [],
    help: {
      description: "Link agent commands and Codex guidance into tool homes.",
    },
    flags: {
      dryRun: { type: Boolean, default: false },
      dotfiles: { type: String },
      home: { type: String },
    },
  });
  if (parsed._.length > 0) {
    consola.error(`unexpected positional argument: ${parsed._[0]}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.flags.dotfiles === "" || parsed.flags.home === "") {
    consola.error(`--dotfiles and --home require non-empty values\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  const home = parsed.flags.home ?? process.env["HOME"] ?? homedir();
  const dotfiles = resolve(
    parsed.flags.dotfiles ?? process.env["DOTFILES"] ?? join(home, "dotfiles"),
  );
  await activatePostMergeHook(dotfiles, parsed.flags.dryRun);
  await linkPath(
    resolve(dotfiles, "agents/commands"),
    resolve(home, ".claude/commands"),
    parsed.flags.dryRun,
  );
  await linkPath(
    resolve(dotfiles, "agents/codex/AGENTS.md"),
    resolve(home, ".codex/AGENTS.md"),
    parsed.flags.dryRun,
  );
  await linkPath(
    resolve(dotfiles, "agents/commands"),
    resolve(home, ".codex/prompts"),
    parsed.flags.dryRun,
  );
  await linkPath(
    resolve(dotfiles, "agents/commands"),
    resolve(home, ".gemini/antigravity/global_workflows"),
    parsed.flags.dryRun,
  );
  print(`✅ Agent asset links complete. Source root: ${dotfiles}`);
  if (failures > 0) process.exitCode = 1;
}

await main();
