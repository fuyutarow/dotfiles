#!/usr/bin/env bun
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cli as cleyeCli } from "cleye";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import cliPackage from "#root/package.json" with { type: "json" };
import { dirname } from "node:path";
import { homedir } from "node:os";
import {
  declaredToolCommands,
  conflictLine,
  findCommandOwners,
  getTool,
  toolDeclaration,
  type ToolDeclaration,
} from "#src/tool-tiers.ts";

const cli = standardCli(cleyeCli, cliPackage);

function auditCommand(declaration: ToolDeclaration): boolean {
  const installed = Bun.which(declaration.command) !== null;
  const status = installed ? "✅" : "❌";
  process.stdout.write(
    `${status} ${declaration.command} (${declaration.tier} ${declaration.kind} ${declaration.package})\n`,
  );
  return !installed;
}

async function main(): Promise<void> {
  const parsed = cli({
    name: "tool",
    strictFlags: true,

    parameters: ["<action>", "[command]"],
    help: {
      description:
        "Look up declared Homebrew tools or install one declared formula or cask on first need.",
    },
  });
  if (parsed._.length > 2) {
    process.stderr.write(
      "FATAL: tool accepts an action and at most one command\n",
    );
    process.exitCode = 2;
    return;
  }
  const [action, command] = parsed._;
  if (action === "audit" && command === undefined) {
    const declarations = await declaredToolCommands(REPO_ROOT);
    const missing = declarations
      .filter((declaration) => auditCommand(declaration))
      .map(({ command: name }) => name);
    const brew = Bun.which("brew");
    const conflicts =
      brew === null
        ? []
        : (
            await findCommandOwners({
              path: process.env["PATH"] ?? "",
              home: homedir(),
              brewPrefix: dirname(dirname(brew)),
              declared: declarations.map(({ command: name }) => name),
            })
          ).conflicts;
    for (const conflict of conflicts)
      process.stdout.write(`❌ ${conflictLine(conflict)}\n`);
    process.stdout.write("---\n");
    if (missing.length === 0 && conflicts.length === 0)
      process.stdout.write(
        "All declared Homebrew commands installed, one owner per command.\n",
      );
    else
      process.stdout.write(
        `${missing.length} missing; ${conflicts.length} command(s) with two owners; use mise run tool:get <cmd> for missing commands and rip the extra file.\n`,
      );
    process.exitCode = missing.length === 0 && conflicts.length === 0 ? 0 : 1;
    return;
  }
  if (command === undefined || (action !== "which" && action !== "get")) {
    process.stderr.write(
      "FATAL: usage: tool which <cmd> | tool get <cmd> | tool audit\n",
    );
    process.exitCode = 2;
    return;
  }
  if (action === "which") {
    const declaration = await toolDeclaration(REPO_ROOT, command);
    process.stdout.write(
      declaration === undefined
        ? `${command} undeclared\n`
        : `${command} ${declaration.tier} ${declaration.kind} ${declaration.package}\n`,
    );
    return;
  }
  const result = await getTool(REPO_ROOT, command);
  if (result.status === "undeclared") {
    process.stderr.write(
      "declare it in mise.toml (core) or mise.ondemand.toml first, or run it via uvx/bunx\n",
    );
    process.exitCode = 1;
    return;
  }
  if (result.status === "present") {
    process.stdout.write(
      `${command} is already installed (${result.declaration.tier} ${result.declaration.kind} ${result.declaration.package})\n`,
    );
    return;
  }
  if (result.status === "installed") {
    process.stdout.write(
      `installed ${command} (${result.declaration.tier} ${result.declaration.kind} ${result.declaration.package})\n`,
    );
    return;
  }
  process.stderr.write(
    `brew install ${result.declaration.kind === "cask" ? `--cask ${result.declaration.package}` : result.declaration.package} failed (exit ${result.exitCode})\n`,
  );
  process.exitCode = 1;
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    process.stderr.write(
      `FATAL: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  });
}
