// The commands that install and update a declared package: mise does it as Homebrew would, without Homebrew.

/** The command that brings one installed formula to its newest version. */
export const upgradeCommand = (
  root: string,
  name: string,
): [string, ...string[]] => [
  "mise",
  "-C",
  root,
  "bootstrap",
  "packages",
  "upgrade",
  "--yes",
  `brew:${name}`,
];

/** The command that installs one declared package of either tier. */
export const installCommand = (
  root: string,
  kind: "formula" | "cask",
  name: string,
): string[] => [
  "mise",
  "-C",
  root,
  "-E",
  "ondemand",
  "bootstrap",
  "packages",
  "apply",
  "--yes",
  `${kind === "cask" ? "brew-cask" : "brew"}:${name}`,
];
