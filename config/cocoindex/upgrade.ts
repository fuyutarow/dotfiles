// The task up:ccc of `mise run up`: upgrade cocoindex-code (ccc), prove the new version still carries
// what dotfiles patches, and restart the daemon; nothing changes while a project is indexing.
// uv writes ~/.local/bin/ccc, so the owned entry is put back after every uv call that may write it.
// Exit: 0 when ccc is current, upgraded and verified, absent, or deferred by an index build; 1 when
// the upgrade failed, a new version failed verification and was rolled back to the old one, the
// owned entry could not be put back, or the daemon did not restart on a verified new version.
import { installCccEntry, uvCccScript } from "@dotfiles/repo/install-mcp.ts";
import { errorMessage } from "@dotfiles/shared/src/result.ts";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const TOOL = "cocoindex-code";
const PYTHON = join(homedir(), ".local/share/uv/tools", TOOL, "bin/python");
// config/cocoindex/ccc_gpu_only.py replaces this method; a version without it would silently
// embed through ccc's own loader, off the fixed GPU reservation.
const CONTRACT = [
  "from cocoindex.ops.sentence_transformers import SentenceTransformerEmbedder as E",
  "assert callable(getattr(E, '_get_model', None)), 'SentenceTransformerEmbedder._get_model is gone'",
  "import cocoindex_code.cli, cocoindex_code.daemon",
].join("\n");

async function installedVersion(): Promise<string | undefined> {
  const list = await $`uv tool list`.nothrow().quiet().text();
  return new RegExp(`^${TOOL} v(\\S+)`, "mu").exec(list)?.[1];
}

async function verified(): Promise<string | undefined> {
  const check = await $`${PYTHON} -c ${CONTRACT}`.nothrow().quiet();
  if (check.exitCode !== 0)
    return check.stderr.toString().trim().split("\n").at(-1);
  return undefined;
}

// uv's script is named as the entry, so ccc-backend can never end at the owned entry itself.
async function holdEntry(): Promise<boolean> {
  return installCccEntry(homedir(), uvCccScript(homedir())).then(
    () => true,
    (error: unknown) => {
      process.stderr.write(
        `ccc: owned entry not put back at ~/.local/bin/ccc: ${errorMessage(error)}; ` +
          "run `mise run cc:install-mcp`\n",
      );
      return false;
    },
  );
}

// Where systemd owns the daemon, `ccc daemon restart` would fork a second one outside its limits.
async function restartDaemon(): Promise<number> {
  const unit = join(homedir(), ".config/systemd/user/ccc-daemon.service");
  const command = existsSync(unit)
    ? ["systemctl", "--user", "restart", "ccc-daemon"]
    : ["ccc", "daemon", "restart"];
  const restart = await $`${command}`.nothrow();
  if (restart.exitCode !== 0) {
    process.stderr.write(
      `ccc: daemon not restarted: \`${command.join(" ")}\` exited ${restart.exitCode}\n`,
    );
    return 1;
  }
  say("ccc: daemon restarted on the new version");
  return 0;
}

// uv replaces the tool's environment in place, so a daemon mid-build would import a mix of old and
// new modules. Both the upgrade and the restart therefore wait for a daemon with no build running.
async function indexing(): Promise<boolean> {
  const status = await $`ccc daemon status`.nothrow().quiet().text();
  return /\[indexing\]/u.test(status);
}

async function main(): Promise<number> {
  const before = await installedVersion();
  if (before === undefined) {
    say("ccc is not installed here; nothing to upgrade");
    return 0;
  }
  if (await indexing()) {
    say(
      `ccc ${before}: a project is indexing, so the upgrade waits for the next run ` +
        "(`ccc daemon status` lists no [indexing] project when it can go)",
    );
    return 0;
  }
  const upgrade = await $`uv tool upgrade ${TOOL}`.nothrow();
  const held = await holdEntry();
  if (upgrade.exitCode !== 0) return 1;
  const after = await installedVersion();
  if (after === before) {
    say(`ccc ${before} is current`);
    return held ? 0 : 1;
  }
  const failure = await verified();
  if (failure !== undefined) {
    process.stderr.write(
      `ccc ${after} failed verification (${failure}); rolling back to ${before}\n`,
    );
    await $`uv tool install --force ${`${TOOL}[full]==${before}`}`.nothrow();
    await holdEntry();
    return 1;
  }
  say(`ccc ${before} -> ${after}; patched entry points verified`);
  const restarted = await restartDaemon();
  return held ? restarted : 1;
}

process.exitCode = await main();
