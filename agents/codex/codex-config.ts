// `mise run codex:config` — converge declared Codex settings into the Codex-owned config.
// Exit: 0 converged/no-op · 1 drift in check mode or still drifting · 2 bad declaration/config.
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { drift, edit, readDeclared, readLive } from "#root/sandbox-network.ts";
import { configHome } from "#root/runtime.ts";

class ConfigUnwritten extends TaggedError("ConfigUnwritten")<{
  message: string;
}> {}

class HomeUnresolved extends TaggedError("HomeUnresolved")<{
  message: string;
}> {}

async function main(): Promise<number> {
  const dotfiles =
    process.env["DOTFILES"] ??
    join(process.env["HOME"] ?? homedir(), "dotfiles");
  const checkOnly = process.argv.includes("--check");
  if (process.argv.slice(2).some((arg) => arg !== "--check")) {
    process.stderr.write("codex:config: usage: codex-config.ts [--check]\n");
    return 2;
  }
  const declared = await readDeclared(dotfiles);
  if (declared instanceof Error) {
    process.stderr.write(`codex:config: ${declared.message}\n`);
    return 2;
  }
  const resolvedHome = await Result.tryPromise({
    try: () => configHome(dotfiles),
    catch: (cause) => new HomeUnresolved({ message: errorMessage(cause) }),
  });
  if (resolvedHome.isErr()) {
    process.stderr.write(`codex:config: ${resolvedHome.error.message}\n`);
    return 2;
  }
  const home = resolvedHome.value;
  const before = await readLive(home);
  if (before instanceof Error) {
    process.stderr.write(`codex:config: ${before.message}\n`);
    return 2;
  }
  const differences = drift(declared, before);
  if (differences.length === 0) {
    // Quiet on convergence so deploy hooks remain silent when there is no work.
    return 0;
  }
  const path = join(home, ".codex/config.toml");
  if (checkOnly) {
    process.stderr.write(`codex:config: drift — ${differences.join("; ")}\n`);
    return 1;
  }
  const write = await Result.tryPromise({
    try: async () => {
      await mkdir(join(home, ".codex"), { recursive: true });
      await Bun.write(path, edit(before.contents, declared));
    },
    catch: (cause) => new ConfigUnwritten({ message: errorMessage(cause) }),
  });
  if (write.isErr()) {
    process.stderr.write(
      `codex:config: cannot write ${path}: ${write.error.message}\n`,
    );
    return 2;
  }
  const after = await readLive(home);
  if (after instanceof Error || drift(declared, after).length > 0) {
    process.stderr.write("codex:config: still drifting after write\n");
    return 1;
  }
  process.stdout.write(`codex:config: updated ${path}\n`);
  return 0;
}

process.exitCode = await main();
