// `mise run core:install` and `mise run install:tools` install the declared packages, `mise run up` raises those that are installed: mise
// does both. This says which environments of the declarations apply here, `ondemand` when asked for and `wsl` on WSL, first removes
// the formulas declared `state = "absent"`, and after a raise names what Homebrew holds and nothing declares, since nobody raises that.
import { cli } from "cleye";
import { $ } from "bun";
import {
  absentFormulas,
  brewEntries,
} from "@dotfiles/tool-tiers/src/tool-tiers.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";

/** A source build may take hours; this ends one that hangs. */
const INSTALL_MS_MAX = 43_200_000;

/**
 * The formulas that a person installed with brew and that no other formula needs. None without a brew;
 * undefined, and told, when brew cannot say.
 */
async function installedOnRequest(): Promise<string[] | undefined> {
  if (Bun.which("brew") === null) return [];
  const leaves = await $`brew leaves --installed-on-request`.quiet().nothrow();
  if (leaves.exitCode !== 0) {
    process.stderr.write(
      `brew leaves failed (exit ${leaves.exitCode}): ${leaves.stderr.toString().trim()}\n`,
    );
    return undefined;
  }
  return leaves.stdout
    .toString()
    .split("\n")
    .filter((name) => name !== "");
}

/**
 * Uninstalls what is declared absent; false when that could not be done. This step goes away when mise removes
 * brew formulas itself: for brew, `state = "absent"` only warns there.
 */
async function removeAbsent(): Promise<boolean> {
  const absent = new Set(await absentFormulas(REPO_ROOT));
  if (absent.size === 0) return true;
  const installed = await installedOnRequest();
  if (installed === undefined) return false;
  let removed = true;
  for (const name of installed.filter((found) => absent.has(found))) {
    process.stdout.write(`removing ${name}, which is declared absent\n`);
    // Without this, brew also removes dependencies that nothing needs any more, and nobody declared those absent.
    const { exitCode } = await $`brew uninstall --formula ${name}`
      .env({ ...process.env, HOMEBREW_NO_AUTOREMOVE: "1" })
      .nothrow();
    if (exitCode === 0) continue;
    process.stderr.write(`brew uninstall ${name} failed (exit ${exitCode})\n`);
    removed = false;
  }
  return removed;
}

/** The formulas that a person installed with brew and no declaration names; undefined when brew cannot say. */
async function undeclared(): Promise<string[] | undefined> {
  const installed = await installedOnRequest();
  if (installed === undefined) return undefined;
  // One that is declared absent and could not be removed has been told already.
  const declared = new Set([
    ...(await brewEntries(REPO_ROOT)).map(({ name }) => name),
    ...(await absentFormulas(REPO_ROOT)),
  ]);
  return installed.filter((name) => !declared.has(name));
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
  const removed = await removeAbsent();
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
  if (left !== undefined && left.length > 0)
    process.stdout.write(
      `not raised, because nothing declares them: ${left.join(" ")} (declare them in mise.ondemand.toml, declare them \`{ state = "absent" }\` in mise.toml, or brew uninstall)\n`,
    );
  const failed = !removed || left === undefined;
  return code === 0 && failed ? 1 : code;
}

process.exitCode = await main();
