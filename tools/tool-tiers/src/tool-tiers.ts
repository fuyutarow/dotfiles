import { peek } from "@dotfiles/shared/src/peek.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";
import { isAbsolute, join, resolve } from "node:path";
import { readdir, realpath, stat } from "node:fs/promises";
import { errorMessage } from "@dotfiles/shared/src/result.ts";
import { decoded } from "@dotfiles/shared/src/decode.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import { installCommand } from "#src/installer.ts";
import { commandsForFormula, readToolCommandMap } from "#src/tool-commands.ts";

export type ToolTier = "core" | "ondemand";
const TOOL_TIERS: readonly ToolTier[] = ["core", "ondemand"];
export type BrewEntry = {
  tier: ToolTier;
  kind: "formula" | "cask";
  name: string;
};
export type ToolHost = {
  isMac: boolean;
  isLinux: boolean;
  isWsl: boolean;
};
export type ToolDeclaration = {
  command: string;
  tier: ToolTier;
  kind: BrewEntry["kind"];
  package: string;
};
export type ToolGetResult =
  | { status: "undeclared" }
  | { status: "present"; declaration: ToolDeclaration }
  | { status: "installed"; declaration: ToolDeclaration }
  | { status: "failed"; declaration: ToolDeclaration; exitCode: number };

export type CommandConflict = {
  command: string;
  files: string[];
  runs: string;
};
export type CommandFile = { name: string; folder: string; real: string };

export const conflictLine = ({ command, files, runs }: CommandConflict) =>
  `${command}: ${files.join(", ")} (runs: ${runs})`;

/** Command name to real file to the first folder that offers it: two links to one file are one owner. */
export function groupCommands(
  files: readonly CommandFile[],
): Map<string, Map<string, string>> {
  const commands = new Map<string, Map<string, string>>();
  for (const { name, folder, real } of files) {
    const owners = commands.get(name) ?? new Map<string, string>();
    if (!owners.has(real)) owners.set(real, folder);
    commands.set(name, owners);
  }
  return commands;
}

/** The real file behind an executable; a dangling link or a folder is no command. */
async function commandFile(path: string): Promise<string | undefined> {
  const found = await peek(stat(path), undefined);
  return found?.isFile() === true && (found.mode & 0o111) !== 0
    ? peek(realpath(path), undefined)
    : undefined;
}

const below = (folder: string, root: string): boolean =>
  folder.startsWith(`${root}/`);

/**
 * The machine layer is the PATH folders under HOME or the Homebrew prefix. System folders, mise's folders and the rustup
 * proxies that mise's rust support keeps in ~/.cargo/bin are other layers: a name there too is no second owner.
 * A declared Homebrew command for which another file is selected is a conflict wherever that file is, except in mise's.
 */
export async function findCommandOwners({
  path,
  home,
  brewPrefix,
  declared,
}: {
  path: string;
  home: string;
  brewPrefix: string;
  declared: readonly string[];
}): Promise<{ conflicts: CommandConflict[]; unreadable: string[] }> {
  const mise = join(home, ".local/share/mise");
  const cargo = join(home, ".cargo/bin");
  const rustup = await commandFile(join(cargo, "rustup"));
  const folders = [
    ...new Set(path.split(":").filter((entry) => isAbsolute(entry))),
  ]
    .map((folder) => resolve(folder))
    .filter(
      (folder) =>
        (below(folder, home) || below(folder, brewPrefix)) &&
        !below(folder, mise),
    );
  const unreadable: string[] = [];
  const listed = await Promise.all(
    folders.map(async (folder) => {
      const names = await readdir(folder).catch((error: unknown) => {
        // A folder of PATH that is not there offers nothing; another failure hides what it offers.
        if (!/^(ENOENT|ENOTDIR)/u.test(errorMessage(error)))
          unreadable.push(folder);
        return [];
      });
      return Promise.all(
        names.map(async (name) => {
          const real = await commandFile(join(folder, name));
          return real === undefined || (folder === cargo && real === rustup)
            ? undefined
            : { name, folder, real };
        }),
      );
    }),
  );
  const runs = (command: string) => Bun.which(command, { PATH: path });
  const conflicts = [
    ...groupCommands(listed.flat().filter((file) => file !== undefined)),
  ]
    .filter(([, owners]) => owners.size > 1)
    .map(([command, owners]) => {
      const files = [...owners.values()].map((folder) => join(folder, command));
      return { command, files, runs: runs(command) ?? files.join(", ") };
    });
  const told = new Set(conflicts.map(({ command }) => command));
  for (const command of declared) {
    const homebrew = join(brewPrefix, "bin", command);
    const wanted = await commandFile(homebrew);
    const selected = runs(command);
    if (
      told.has(command) ||
      wanted === undefined ||
      selected === null ||
      below(selected, mise) ||
      (await commandFile(selected)) === wanted
    )
      continue;
    conflicts.push({ command, files: [selected, homebrew], runs: selected });
  }
  return { conflicts, unreadable };
}

export function currentToolHost(): ToolHost {
  const isLinux = process.platform === "linux";
  return {
    isMac: process.platform === "darwin",
    isLinux,
    isWsl: isLinux && isWslDistro(),
  };
}

/** Where each tier is declared. */
export const DECLARATIONS: Readonly<Record<ToolTier, string>> = {
  core: "mise.toml",
  ondemand: "mise.ondemand.toml",
};

const Package = z.union([
  z.string().transform(() => ({ os: undefined, env: undefined })),
  z.strictObject({
    os: z.enum(["linux", "macos"]).optional(),
    env: z.literal("wsl").optional(),
  }),
]);
const Declared = z.object({
  bootstrap: z.object({
    packages: z.record(
      z.templateLiteral([z.enum(["brew", "brew-cask"]), ":", z.string()]),
      Package,
    ),
  }),
});

/** The packages that a declaration names; those of this host alone when one is given. */
export function parseBrewEntries(
  text: string,
  tier: ToolTier,
  host?: ToolHost,
): BrewEntry[] {
  const { packages } = decoded(Declared, Bun.TOML.parse(text)).bootstrap;
  return Object.entries(packages)
    .filter(
      ([, { os, env }]) =>
        host === undefined ||
        ((os === undefined || (os === "macos" ? host.isMac : host.isLinux)) &&
          (env === undefined || host.isWsl)),
    )
    .map(([key]) => {
      const [manager = "", name = ""] = key.split(/:(.*)/u);
      return { tier, kind: manager === "brew" ? "formula" : "cask", name };
    });
}

export async function brewEntries(
  root: string,
  host: ToolHost = currentToolHost(),
): Promise<BrewEntry[]> {
  const entries: BrewEntry[] = [];
  for (const tier of TOOL_TIERS) {
    const file = join(root, DECLARATIONS[tier]);
    entries.push(...parseBrewEntries(await Bun.file(file).text(), tier, host));
  }
  return entries;
}

export async function toolDeclaration(
  root: string,
  command: string,
  host: ToolHost = currentToolHost(),
): Promise<ToolDeclaration | undefined> {
  const commandMap = await readToolCommandMap();
  const entries = await brewEntries(root, host);
  const matching = await Promise.all(
    entries.map(async (candidate) => ({
      candidate,
      commands: await commandsForFormula(candidate.name, commandMap),
    })),
  );
  for (const tier of TOOL_TIERS) {
    const match = matching.find(
      ({ candidate, commands }) =>
        candidate.tier === tier &&
        (candidate.kind === "formula" || commandMap.has(candidate.name)) &&
        commands.includes(command),
    );
    if (match !== undefined)
      return {
        command,
        tier,
        kind: match.candidate.kind,
        package: match.candidate.name,
      };
  }
  return undefined;
}

export async function declaredToolCommands(
  root: string,
  host: ToolHost = currentToolHost(),
): Promise<ToolDeclaration[]> {
  const commandMap = await readToolCommandMap();
  const entries = await brewEntries(root, host);
  const declarations: ToolDeclaration[] = [];
  const seen = new Set<string>();
  const mapped = (
    await Promise.all(
      entries
        .filter(
          (entry) => entry.kind === "formula" || commandMap.has(entry.name),
        )
        .map(async (entry) =>
          (await commandsForFormula(entry.name, commandMap)).map((command) => ({
            command,
            tier: entry.tier,
            kind: entry.kind,
            package: entry.name,
          })),
        ),
    )
  ).flat();
  for (const declaration of mapped) {
    if (seen.has(declaration.command)) continue;
    seen.add(declaration.command);
    declarations.push(declaration);
  }
  return declarations;
}

export async function getTool(
  root: string,
  command: string,
  options: {
    host?: ToolHost;
    isInstalled?: (command: string) => boolean;
    install?: (kind: BrewEntry["kind"], packageName: string) => Promise<number>;
  } = {},
): Promise<ToolGetResult> {
  const declaration = await toolDeclaration(root, command, options.host);
  if (declaration === undefined) return { status: "undeclared" };
  const isInstalled =
    options.isInstalled ?? ((name) => Bun.which(name) !== null);
  if (isInstalled(command)) return { status: "present", declaration };
  const install =
    options.install ??
    (async (kind, packageName) =>
      (await Bun.$`${installCommand(root, kind, packageName)}`.nothrow())
        .exitCode);
  const exitCode = await install(declaration.kind, declaration.package);
  return exitCode === 0
    ? { status: "installed", declaration }
    : { status: "failed", declaration, exitCode };
}
