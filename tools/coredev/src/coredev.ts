#!/usr/bin/env bun
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cli as cleyeCli } from "cleye";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";
import {
  executeSelection,
  isApprovedRemoteAlias,
  readSelection,
  remoteRunner,
  renderSelection,
  systemRunner,
  type HostKind,
  type SelectionPhase,
} from "#src/deployment.ts";
import { HostNotApproved, readApprovedHost } from "#src/hosts.ts";
import pkg from "#root/package.json" with { type: "json" };
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

/** The deploy target could not be turned into a host kind. */
class TargetRefused extends TaggedError("TargetRefused")<{
  message: string;
}> {}

const cli = standardCli(cleyeCli, pkg);

const parsed = cli({
  name: "coredev",
  version: pkg.version,
  strictFlags: true,

  parameters: ["<command>", "[arguments...]"],
  help: { description: "Select canonical core dotfiles deployment tasks." },
  flags: {
    dryRun: {
      type: Boolean,
      description: "Print the declared task selection without executing it.",
    },
  },
});

const [command, ...args] = parsed._;

function fail(message: string, code = 1): void {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

function currentHostKind(): HostKind {
  if (process.platform === "darwin") return "mac";
  return isWslDistro() ? "wsl" : "linux";
}

const targetUnread = (cause: unknown) =>
  new TargetRefused({ message: errorMessage(cause) });

async function targetKind(
  target: string,
): Promise<Result<HostKind, TargetRefused | HostNotApproved>> {
  if (target === "local") return Result.ok(currentHostKind());
  if (!isApprovedRemoteAlias(target))
    return Result.err(
      new TargetRefused({
        message: `invalid approved host alias: ${target}`,
      }),
    );
  const loaded = await Result.tryPromise({
    try: () => readApprovedHost(target),
    catch: targetUnread,
  });
  if (loaded.isErr()) return Result.err(loaded.error);
  return loaded.value.map((approved) => approved.kind);
}

function dotfilesRoot(): string {
  return process.env["DOTFILES"] ?? REPO_ROOT;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown coredev failure";
}

async function main(): Promise<void> {
  const phase: SelectionPhase = command === "doctor" ? "doctor" : "deploy";
  if (command !== "deploy" && command !== "doctor") {
    fail(
      "usage: coredev deploy <target> [--dry-run] | coredev doctor [<target>]",
      2,
    );
    return;
  }
  if (
    (command === "deploy" && args.length !== 1) ||
    (command === "doctor" && args.length > 1)
  ) {
    fail(
      "usage: coredev deploy <target> [--dry-run] | coredev doctor [<target>]",
      2,
    );
    return;
  }
  if (command === "doctor" && parsed.flags.dryRun === true) {
    fail("coredev doctor does not accept --dry-run", 2);
    return;
  }
  const target = command === "doctor" ? (args[0] ?? "local") : args[0];
  if (target === undefined) {
    fail("deploy target is required", 2);
    return;
  }
  const resolved = await targetKind(target);
  if (resolved.isErr()) {
    fail(resolved.error.message);
    return;
  }
  const kind = resolved.value;
  const dotfiles = dotfilesRoot();
  const runner =
    target === "local" ? systemRunner : remoteRunner(target, systemRunner);
  const selected = await readSelection(dotfiles, kind, phase, runner);
  if (selected.isErr()) {
    fail(selected.error.message);
    return;
  }
  const selection = selected.value;
  if (parsed.flags.dryRun === true) {
    process.stdout.write(`${renderSelection(target, selection)}\n`);
    return;
  }
  process.stdout.write(`coredev ${phase}: ${target} (${kind})\n`);
  const executed = await executeSelection(
    dotfiles,
    selection,
    runner,
    (line) => {
      process.stdout.write(`${line}\n`);
    },
  );
  if (executed.isErr()) fail(executed.error.message);
}

class CoredevNotRun extends TaggedError("CoredevNotRun")<{
  message: string;
}> {}

const result = await Result.tryPromise({
  try: main,
  catch: (cause: unknown) =>
    new CoredevNotRun({ message: errorMessage(cause) }),
});
if (result.isErr()) fail(result.error.message);
