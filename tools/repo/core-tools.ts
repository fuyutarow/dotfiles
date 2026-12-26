// mise.toml owns the package list; tool-tiers owns its command map; this checks prefixes.
import { existsNow } from "@dotfiles/shared/src/files.ts";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  commandsForFormula,
  readToolCommandMap,
} from "@dotfiles/tool-tiers/src/tool-commands.ts";
import {
  DECLARATIONS,
  currentToolHost,
  parseBrewEntries,
  type ToolHost,
} from "@dotfiles/tool-tiers/src/tool-tiers.ts";

export const LINUXBREW = "/home/linuxbrew/.linuxbrew";

export async function coreCommands(
  root: string,
  options: { isWsl?: boolean } = {},
): Promise<string[]> {
  const detectedHost = currentToolHost();
  const host: ToolHost = {
    ...detectedHost,
    isWsl: options.isWsl ?? detectedHost.isWsl,
  };
  const commandMap = await readToolCommandMap();
  const text = await Bun.file(join(root, DECLARATIONS.core)).text();
  const names = (
    await Promise.all(
      parseBrewEntries(text, "core", host).map(async ({ kind, name }) => {
        const base = name.split("/").at(-1) ?? name;
        if (
          (base === "codex" && !host.isWsl) ||
          (kind === "cask" && !commandMap.has(base))
        )
          return [];
        return commandsForFormula(name, commandMap);
      }),
    )
  ).flat();
  return [...new Set(names)];
}

/** Where the packages lie; mise installs at these two alone. */
export const brewPrefix = (platform = process.platform): string =>
  platform === "darwin" ? "/opt/homebrew" : LINUXBREW;

export function prefixPaths(prefix: string): string[] {
  return [
    join(prefix, "bin"),
    join(prefix, "sbin"),
    join(prefix, "opt/rustup/bin"),
  ];
}
export async function corePathProblems(
  commands: readonly string[],
  prefix: string,
  path: string,
): Promise<string[]> {
  const physicalPrefix = existsNow(prefix) ? await realpath(prefix) : undefined;
  return Promise.all(
    commands.map(async (command) => {
      const resolved = Bun.which(command, { PATH: path });
      // Shared hosts can expose HOME through a mount alias (/home2 vs /export/home/home2).
      // Ownership is filesystem identity, not whichever spelling shellenv returns.
      const physicalResolved =
        resolved === null ? undefined : await realpath(resolved);
      return resolved !== null &&
        physicalPrefix !== undefined &&
        (physicalResolved?.startsWith(`${physicalPrefix}/`) ?? false)
        ? null
        : `${command}: ${resolved ?? "missing"} (expected ${prefix}/)`;
    }),
  ).then((problems) => problems.filter((problem) => problem !== null));
}
