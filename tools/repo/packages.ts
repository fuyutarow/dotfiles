// `mise run core:install` and `mise run install:tools`: mise installs the declared packages. This only says which environments of
// the declarations apply here: `ondemand` when asked for, `wsl` on WSL.
import { cli } from "cleye";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";

/** A source build may take hours; this ends one that hangs. */
const INSTALL_MS_MAX = 43_200_000;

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
    },
  });
  if (parsed._.length > 0) {
    process.stderr.write(`unexpected argument(s): ${parsed._.join(" ")}\n`);
    return 2;
  }
  const environments = [
    ...(parsed.flags.ondemand === true ? ["ondemand"] : []),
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
      "apply",
      "--yes",
    ],
    {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      timeout: INSTALL_MS_MAX,
    },
  );
  return child.exited;
}

process.exitCode = await main();
