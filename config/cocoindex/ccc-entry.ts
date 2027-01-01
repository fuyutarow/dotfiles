#!/usr/bin/env bun
// The `ccc` people and agents type, used as its makers describe it. What this machine adds is done here, not asked of the caller:
// a search tells how old its index is and marks rows whose file is gone (rr about), an update records its revision and a first
// index is measured (rr index), and the daemon belongs to systemd, because `ccc daemon restart` starts a second one beside it.
import { homedir } from "node:os";
import { join } from "node:path";
import { uvCccScript } from "@dotfiles/repo-retrieve/src/ccc-engine.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

// argv-forwarding: cocoindex-code ccc (preserve downstream flags and operands)
const args = Bun.argv.slice(2);
const [verb = "", sub = ""] = args;
const run = async (command: string[]) =>
  Bun.spawn(command, { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
    .exited;
const router = join(REPO_ROOT, "tools/repo-retrieve/src/repo-retrieve.ts");
const rr = (...words: string[]) => run([process.execPath, router, ...words]);
const engine = async () => {
  const script = uvCccScript(homedir());
  if (await Bun.file(script).exists()) return run([script, ...args]);
  process.stderr.write(
    `ccc: not installed (no ${script}); run \`mise run cc:install-mcp\`\n`,
  );
  return 127;
};
const unit = join(homedir(), ".config/systemd/user/ccc-daemon.service");

const search = async () => {
  const words: string[] = [];
  const options: string[] = [];
  for (let at = 1; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--") words.push(...args.slice(at + 1));
    if (arg === "--") break;
    if (["--lang", "--path", "--offset", "--limit"].includes(arg))
      options.push(`${arg}=${args[(at += 1)]}`);
    else if (arg.startsWith("--")) options.push(arg);
    else words.push(arg);
  }
  if (options.includes("--refresh")) await rr("index");
  return rr(
    "about",
    words.join(" "),
    ...options.filter((option) => option !== "--refresh"),
  );
};

let ended = engine;
if (!args.includes("--help") && verb === "index") ended = () => rr("index");
if (!args.includes("--help") && verb === "search") ended = search;
if (
  verb === "daemon" &&
  ["restart", "stop"].includes(sub) &&
  (await Bun.file(unit).exists())
)
  ended = () => run(["systemctl", "--user", sub, "ccc-daemon"]);
process.exitCode = await ended();
