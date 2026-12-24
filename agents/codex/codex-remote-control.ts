import { consola } from "consola";
// `mise run codex:remote-control` — converge the Codex app-server daemon's remote control to
// agents/codex/app-server.toml. Idempotent: no drift → no command (so a live daemon is never
// restarted for nothing). On managed-daemon drift it runs `codex app-server daemon
// enable-remote-control` (or disable-), which persists the setting AND restarts a running daemon
// — measured 2026-10-01, the help text's "currently running" means a restart, so sessions on it
// are resumed, not kept. An unmanaged direct app-server is an ownership boundary: report it and
// leave it untouched, because daemon settings cannot synchronize that server.
// Also run by agents/codex/codex-update.ts after every update. No argv (no Cleye boundary owed).
// Exit: 0 converged/skipped · 1 unresolved or unmanaged drift · 2 broken declaration.
import { homedir } from "node:os";
import { join } from "node:path";
import { drift, readDeclared, readLive } from "#root/remote-control.ts";

async function main(): Promise<number> {
  const home = process.env["HOME"] ?? homedir();
  const dotfiles = process.env["DOTFILES"] ?? join(home, "dotfiles");

  if (Bun.which("codex") === null) {
    consola.log("codex-remote-control: codex absent — skipped");
    return 0;
  }
  const read = await readDeclared(dotfiles);
  if (read.isErr()) {
    consola.error(`codex-remote-control: ${read.error.message}`);
    return 2;
  }
  const declared = read.value;
  const live = await readLive(home);
  const before = drift(declared, live);
  if (live.unmanaged === true) {
    consola.error(
      [
        `codex-remote-control: drift — ${before.join("; ")}`,
        "codex-remote-control: unmanaged app-server detected; daemon settings cannot synchronize it safely, so no change was made.",
        "codex-remote-control: when its owning desktop or SSH session is no longer in use, replace it as a managed daemon, then rerun mise run codex:remote-control.",
      ].join("\n"),
    );
    return 1;
  }
  if (before.length === 0) {
    consola.log(
      `codex-remote-control: remote control ${declared ? "enabled" : "disabled"} — matches the declaration`,
    );
    return 0;
  }
  consola.log(`codex-remote-control: drift — ${before.join("; ")}`);
  const verb = declared ? "enable-remote-control" : "disable-remote-control";
  const proc = Bun.spawn(["codex", "app-server", "daemon", verb], {
    stdout: "inherit",
    stderr: "inherit",
    timeout: 2 * 60_000,
  });
  await proc.exited;
  const after = drift(declared, await readLive(home));
  if (after.length > 0) {
    consola.error(
      `codex-remote-control: still drifting after '${verb}' — ${after.join("; ")}`,
    );
    return 1;
  }
  consola.log(`codex-remote-control: converged (${verb})`);
  return 0;
}

process.exitCode = await main();
