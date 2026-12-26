// `mise run core:install` and `mise run install:tools` install the declared packages, `mise run up` raises those that are installed: mise
// does both. This says which environments of the declarations apply here, `ondemand` when asked for and `wsl` on WSL, and after a raise
// names what Homebrew holds and nothing declares, since nobody raises that.
import { cli } from "cleye";
import { $ } from "bun";
import { brewEntries } from "@dotfiles/tool-tiers/src/tool-tiers.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";

/** A source build may take hours; this ends one that hangs. */
const INSTALL_MS_MAX = 43_200_000;

/** The formulas that a person installed with brew and no declaration names. */
async function undeclared(): Promise<string[]> {
  if (Bun.which("brew") === null) return [];
  const declared = new Set(
    (await brewEntries(REPO_ROOT)).map(({ name }) => name),
  );
  const leaves = await $`brew leaves --installed-on-request`.quiet().nothrow();
  return leaves.stdout
    .toString()
    .split("\n")
    .filter((name) => name !== "" && !declared.has(name));
}

async function main(): Promise<number> {
  const parsed = cli({
    name: "packages.ts",
    strictFlags: true,
    parameters: [],
    flags: {
      ondemand: {
        type: Boolean,
        description: "the packages of mise.ondemand.toml as well",
      },
      upgrade: {
        type: Boolean,
        description: "raise the installed packages of both tiers",
      },
    },
  });
  if (parsed._.length > 0) {
    process.stderr.write(`unexpected argument(s): ${parsed._.join(" ")}\n`);
    return 2;
  }
  const upgrade = parsed.flags.upgrade === true;
  const environments = [
    ...(upgrade || parsed.flags.ondemand === true ? ["ondemand"] : []),
    ...(isWslDistro() ? ["wsl"] : []),
  ];
  const child = Bun.spawn(
    [
      "mise",
      "-C",
      REPO_ROOT,
      ...(environments.length === 0 ? [] : ["-E", environments.join(",")]),
      "bootstrap",
      "packages",
      upgrade ? "upgrade" : "apply",
      "--yes",
    ],
    {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      timeout: INSTALL_MS_MAX,
    },
  );
  const code = await child.exited;
  const left = upgrade ? await undeclared() : [];
  if (left.length > 0)
    process.stdout.write(
      `not raised, because nothing declares them: ${left.join(" ")} (declare them in mise.ondemand.toml, or brew uninstall)\n`,
    );
  return code;
}

process.exitCode = await main();
