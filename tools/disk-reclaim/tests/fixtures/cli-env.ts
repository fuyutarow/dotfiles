import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Every filesystem declaration and executable used by the spawned CLI is isolated. */
export function cliEnv(
  root: string,
  config: { repoRoots?: string[]; scratchRoots?: string[] } = {},
) {
  const home = join(root, "home");
  const bin = join(root, "bin");
  const procRoot = join(root, "proc");
  const tmpfsRoot = join(root, "tmpfs");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(procRoot, { recursive: true });
  mkdirSync(tmpfsRoot, { recursive: true });
  // The fixture's empty owner inventory explicitly declares its workspaces unrecorded.
  const inventory = join(root, "runs.json");
  writeFileSync(inventory, "[]");
  writeFileSync(
    join(bin, "agx"),
    `#!${process.execPath}\nprocess.stdout.write(await Bun.file(${JSON.stringify(inventory)}).text());\n`,
  );
  chmodSync(join(bin, "agx"), 0o755);
  for (const name of ["jj", "git", "lsattr", "pgrep", "sh", "true"]) {
    const source = Bun.which(name);
    if (source !== null) symlinkSync(source, join(bin, name));
  }
  const declaration = join(root, "reclaim.toml");
  writeFileSync(
    declaration,
    [
      `repo_roots = ${JSON.stringify(config.repoRoots ?? [])}`,
      "repos = []",
      `scratch_roots = ${JSON.stringify(config.scratchRoots ?? [])}`,
      `delete_roots = ${JSON.stringify([root])}`,
      'ignore_unreadable_procs = ["sshd"]',
      "session_grace_hours = 24",
      "graveyard_min_age_hours = 24",
      "graveyard_pressure_undo_minutes = 10",
      "[collection_policy.class_rules.ownerless_cache]",
      'default_owner = "fixture"',
      "ttl_days = 14",
      "[collection_policy.class_rules.deregistered_index_db]",
      "ttl_days = 7",
    ].join("\n"),
  );
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  delete inherited["WSL_DISTRO_NAME"];
  const env = {
    ...inherited,
    HOME: home,
    TMPDIR: dirname(root),
    PATH: bin,
    RECLAIM_CONFIG: declaration,
    RECLAIM_STATE_DIR: join(root, "state"),
    RECLAIM_UNIT_PROC_ROOT: procRoot,
    RECLAIM_TEST_TMPFS_ROOT: tmpfsRoot,
    AUDIT_PROJECTS: join(home, "Workspace"),
    KONDO_DIR: home,
    RUSTUP_HOME: join(home, ".rustup"),
    CARGO_HOME: join(home, ".cargo"),
    BUN_INSTALL: join(home, ".bun"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    RIP_GRAVEYARD: join(home, "graveyard"),
  };
  return env;
}
