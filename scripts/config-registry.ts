// The CONFIG REGISTRY — every configuration surface this repo governs, in one file: what declares
// it, how it reaches the machine, who consumes it, who may write it, and what verifies it.
// `mise run config:map` prints it; `mise run config:map -- --check` fails when a config-shaped
// file in the repo is in no row (scripts/config-map.ts). Consumers of the tables:
//   scripts/link-dots.ts       LINKS, ETC_LINKS, RETIRED, TOOL_OWNED
//   scripts/render-home.ts     RENDERED (destinations; the render logic stays there)
//   scripts/doctor.ts          RENDERED (fresh-render comparison)
//   scripts/one-writer-check.ts RENDERED (no symlink at a rendered path)
//
// INV-8 (README → Design): data flows one way — declaration (repo) → deploy → $HOME → runtime —
// and every file has ONE writer. Each row names that writer. The kinds:
//   link          one declaration verbatim at one path (link-dots)       writer: human, in the repo
//   etc-link      the same under /etc, via sudo (WSL)                    writer: human, in the repo
//   rendered      a function of several declarations (render-home)        writer: render-home.ts
//   tool-owned    a real machine-local file a tool rewrites on command    writer: that tool
//   fan-out       agent assets / plugin install → N tools (agents:link, skills:sync)
//                                                                        writer: task from the repo
//   applied       converged into a tool or the OS by a task               writer: the task (from the repo)
//   in-place      read from the checkout itself, never deployed           writer: as named
//   machine-local exists only on the machine, never in the repo           writer: the human there
//
// Zero-dep (node: only), like link-dots.ts and render-home.ts which import it.

// Where a link applies. Required on every row: no row is "everywhere" by omission.
export type When = "all" | "mac" | "wsl" | "linux" | "not-mac";

// Landing targets are SSH aliases; connection details remain in ~/.ssh/config.local.
// `deploy: false` is the registry's inactive/retired switch: retain the row and reason, and set
// it true only when the owner has repaired and reactivated that host. r99-u24 is retained as
// damaged; the inventory records no more specific diagnosis.
export const LAND_HOSTS: readonly {
  alias: string;
  deploy: boolean;
  role: "workstation" | "shared-light";
  brewPrefix: "/home/linuxbrew/.linuxbrew" | "~/.linuxbrew";
  hostnames?: readonly string[];
  reason?: string;
}[] = [
  {
    alias: "sol",
    deploy: true,
    role: "shared-light",
    brewPrefix: "~/.linuxbrew",
    hostnames: ["sol.cc.uec.ac.jp"],
  },
  {
    alias: "r99-u27",
    deploy: true,
    role: "workstation",
    brewPrefix: "/home/linuxbrew/.linuxbrew",
    hostnames: ["R99", "R99-U27"],
  },
  {
    alias: "r99-u24",
    deploy: false,
    role: "workstation",
    brewPrefix: "/home/linuxbrew/.linuxbrew",
    reason: "damaged",
  },
];

export function resolveRole(host: string): {
  role: "workstation" | "shared-light";
  bound: boolean;
} {
  const row = LAND_HOSTS.find(
    (entry) => entry.alias === host || entry.hostnames?.includes(host) === true,
  );
  return { role: row?.role ?? "workstation", bound: row !== undefined };
}

// Coredev is deliberately a selector, not a second deployment system. This is its complete
// authority: task names already owned by mise/tasks, grouped by the capability they realize.
// scripts/deployment-selection.ts is the machine-readable view; tools/coredev executes the
// selected tasks for an approved remote alias or the current local host.
export type CoredevHostKind = "linux" | "wsl" | "mac";
export type CoredevPhase = "deploy" | "doctor";
export type CoredevTask = {
  readonly task: string;
  readonly timeoutSeconds: number;
};
export type CoredevTaskSet = Readonly<
  Record<CoredevPhase, readonly CoredevTask[]>
>;

export const COREDEV_SELECTION: Readonly<
  Record<"core" | CoredevHostKind, CoredevTaskSet>
> = {
  core: {
    deploy: [
      { task: "core:install", timeoutSeconds: 1_800 },
      { task: "deps", timeoutSeconds: 300 },
      { task: "link:dots", timeoutSeconds: 120 },
      { task: "install:ai-clis", timeoutSeconds: 900 },
      { task: "agents:link", timeoutSeconds: 120 },
      { task: "skills:sync", timeoutSeconds: 600 },
      // Before cc:install-mcp, which skips an MCP server whose command is absent.
      { task: "reason-network:install", timeoutSeconds: 120 },
      // On a machine without ccc it first installs cocoindex-code[full] (torch and CUDA, about
      // 6 GB); 120 s timed out on a fresh Ubuntu 26.04 (test:fresh, 2026-11-25). Later runs find
      // ccc on PATH and only re-register servers.
      { task: "cc:install-mcp", timeoutSeconds: 1_800 },
    ],
    doctor: [{ task: "core:doctor", timeoutSeconds: 180 }],
  },
  linux: {
    deploy: [{ task: "codex:runtime", timeoutSeconds: 120 }],
    doctor: [{ task: "codex:runtime:check", timeoutSeconds: 60 }],
  },
  wsl: {
    deploy: [
      { task: "codex:runtime", timeoutSeconds: 120 },
      { task: "tmux:plugins", timeoutSeconds: 300 },
      // After link:dots and cc:install-mcp: the unit is placed and ccc exists.
      { task: "wsl:ccc-daemon", timeoutSeconds: 120 },
      { task: "wsl:capacity:enable", timeoutSeconds: 60 },
    ],
    doctor: [{ task: "codex:runtime:check", timeoutSeconds: 60 }],
  },
  mac: {
    deploy: [
      { task: "codex:runtime", timeoutSeconds: 120 },
      { task: "mac:rosetta", timeoutSeconds: 600 },
      { task: "tmux:plugins", timeoutSeconds: 300 },
      { task: "mac:defaults", timeoutSeconds: 120 },
      { task: "mac:obsidian", timeoutSeconds: 300 },
      { task: "mac:iterm2", timeoutSeconds: 120 },
    ],
    doctor: [{ task: "codex:runtime:check", timeoutSeconds: 60 }],
  },
};

// [when, repo-relative source, home-relative destination]
export const LINKS: readonly (readonly [When, string, string])[] = [
  // The source tokens are resolved from the live Google Drive installation by link-dots.ts; they
  // deliberately contain no account or machine-specific directory name.
  ["all", "@google-drive/root", "Google Drive"],
  ["all", "@google-drive/personal", "Personal-Drive"],
  // --- zsh ---
  // Bun is a Brewfile.core utility. The exec wrapper remains for temporary-HOME renders only.
  ["all", "config/zsh/zshenv", ".zshenv"],
  ["all", "config/zsh/zshrc", ".zshrc"],
  ["mac", "config/zsh/zprofile.mac", ".zprofile"],
  // zprofile.wsl is the Linux login profile (brew shellenv, PATH, sheldon → aliases); its WSL-only
  // parts are guarded. Plain Linux gets it too: without it linuxbrew is off PATH, sheldon never
  // runs and no alias exists (2026-10-05, Vast box: `l`/`p`/`h` not found).
  ["not-mac", "config/zsh/zprofile.wsl", ".zprofile"],
  ["all", "config/sheldon", ".config/sheldon"],
  // bash where it is still the login shell and chsh is not ours (a shared server, sol): the login
  // is handed to zsh, and `ssh host 'cmd'` (read: herdr --remote) gets zshenv's PATH. Plain Linux
  // only — WSL's login shell is zsh and its distro ~/.bashrc is not ours to move aside.
  ["linux", "config/zsh/bash_profile", ".bash_profile"],
  ["linux", "config/zsh/bashrc", ".bashrc"],
  [
    "not-mac",
    "config/zsh/environment.d/10-rip.conf",
    ".config/environment.d/10-rip.conf",
  ],
  [
    "not-mac",
    "config/zsh/environment.d/99-zz-path.conf",
    ".config/environment.d/99-zz-path.conf",
  ],

  // --- git (per-OS identity/credential include) ---
  // git reads BOTH ~/.config/git/config and ~/.gitconfig. The repo's config is linked to the
  // XDG one, which git only reads; ~/.gitconfig is TOOL_OWNED below, so `git config --global`
  // (and gh/lfs, which call it) writes there, not through a link into the repo (INV-8, measured).
  ["all", "config/git/gitconfig", ".config/git/config"],
  ["all", "config/git/ignore", ".config/git/ignore"],
  ["mac", "config/git/local.mac", ".local-gitconfig"],
  ["wsl", "config/git/local.wsl", ".local-gitconfig"],

  // --- ssh (client POLICY only; the host inventory stays machine-local) ---
  // config/ssh/config Includes ~/.ssh/config.local FIRST, and that file holds HostName/Port/User — a
  // tailnet map that must never enter this PUBLIC repo. A missing config.local is not an error
  // (ssh -G still resolves, exit 0), so a fresh clone links cleanly and simply has no hosts yet.
  // The smart-open attach file is linked separately: it needs OpenSSH >= 9.9 (linkSshAttach).
  ["all", "config/ssh/config", ".ssh/config"],

  // --- tmux / herdr (herdr: the config file only — ~/.config/herdr/ also holds live sockets) ---
  ["all", "config/tmux/tmux.conf", ".tmux.conf"],
  ["all", "config/herdr/config.toml", ".config/herdr/config.toml"],

  // User policy is shared; host.toml and repos/ keep their machine-local owners.
  ["all", "agents/agx/agx.toml", ".config/agx/agx.toml"],

  // --- claude code (user-level config; the repo's own project .claude/ is separate) ---
  // The statusline is tools/statusline (package `bin`, ~/.bun/bin/statusline); no link here.
  ["all", "agents/claude/hooks", ".claude/hooks"],
  // ~/.claude/CLAUDE.md, ~/.claude/settings.json and ~/.codex/hooks.json are RENDERED, not linked:
  // each is a function of several declarations (scripts/render-home.ts, renderHome below).
  ["all", "agents/claude/keybindings.json", ".claude/keybindings.json"],
  // Per-file, NOT the whole ~/.claude/agents dir — that directory also holds an unrelated
  // personal agent this repo does not own. Each Claude row of the dispatch roster is its own link.
  [
    "all",
    "agents/claude/agents/sonnet-high.md",
    ".claude/agents/sonnet-high.md",
  ],
  [
    "all",
    "agents/claude/agents/opus-medium.md",
    ".claude/agents/opus-medium.md",
  ],
  [
    "all",
    "agents/claude/agents/sonnet-medium.md",
    ".claude/agents/sonnet-medium.md",
  ],

  // --- codex (user-level hooks; guidance/prompts link, skills copy-install via skills:sync) ---
  ["all", "agents/codex/hooks", ".codex/hooks"],

  // --- vendor-neutral hooks (the hook analogue of ~/.agents/skills) ---
  // hooks.toml there is wired into BOTH the rendered ~/.claude/settings.json and ~/.codex/hooks.json
  // by scripts/render-home.ts, and both call them through this one path.
  ["all", "agents/hooks", ".agents/hooks"],

  // NOTE for every systemd unit below: `systemctl --user disable <unit>` DELETES the symlink placed
  // in ~/.config/systemd/user/ (systemd treats any symlink in the unit path as an enablement link),
  // so a disable leaves the unit `not-found`, not `disabled`. Re-run `mise run link:dots` after one.
  //
  [
    "mac",
    "tools/statusline/statusline-sampler.plist",
    "Library/LaunchAgents/statusline-sampler.plist",
  ],
  [
    "mac",
    "tools/agent-cpu/agent-cpu.plist",
    "Library/LaunchAgents/agent-cpu.plist",
  ],
  ["not-mac", "agents/agx/ws-gc.service", ".config/systemd/user/ws-gc.service"],
  ["not-mac", "agents/agx/ws-gc.timer", ".config/systemd/user/ws-gc.timer"],
  [
    "not-mac",
    "tools/statusline/statusline-sampler.service",
    ".config/systemd/user/statusline-sampler.service",
  ],
  [
    "not-mac",
    "tools/statusline/statusline-sampler.timer",
    ".config/systemd/user/statusline-sampler.timer",
  ],
  [
    "not-mac",
    "agents/agx/agx-doctor.service",
    ".config/systemd/user/agx-doctor.service",
  ],
  [
    "not-mac",
    "agents/agx/agx-doctor.timer",
    ".config/systemd/user/agx-doctor.timer",
  ],
  [
    "not-mac",
    "tools/shared/gpu-sampler.service",
    ".config/systemd/user/gpu-sampler.service",
  ],
  [
    "not-mac",
    "tools/shared/gpu-sampler.timer",
    ".config/systemd/user/gpu-sampler.timer",
  ],
  [
    "not-mac",
    "tools/shared/gpu-stall-notify.service",
    ".config/systemd/user/gpu-stall-notify.service",
  ],
  [
    "not-mac",
    "tools/shared/gpu-stall-notify.path",
    ".config/systemd/user/gpu-stall-notify.path",
  ],
  [
    "not-mac",
    "tools/prompt-archive/prompt-archive.service",
    ".config/systemd/user/prompt-archive.service",
  ],
  [
    "not-mac",
    "tools/prompt-archive/prompt-archive.timer",
    ".config/systemd/user/prompt-archive.timer",
  ],
  [
    "not-mac",
    "tools/herdr-projector/herdr-projector.service",
    ".config/systemd/user/herdr-projector.service",
  ],
  [
    "not-mac",
    "tools/herdr-projector/herdr-projector.path",
    ".config/systemd/user/herdr-projector.path",
  ],
  [
    "not-mac",
    "tools/herdr-projector/herdr-projector.path",
    ".config/systemd/user/default.target.wants/herdr-projector.path",
  ],
  [
    "not-mac",
    "tools/herdr-projector/herdr-projector.timer",
    ".config/systemd/user/herdr-projector.timer",
  ],
  [
    "not-mac",
    "tools/herdr-projector/herdr-projector.timer",
    ".config/systemd/user/timers.target.wants/herdr-projector.timer",
  ],
  [
    "not-mac",
    "tools/agent-cpu/agent-cpu.service",
    ".config/systemd/user/agent-cpu.service",
  ],
  [
    "not-mac",
    "tools/agent-cpu/agent-cpu.timer",
    ".config/systemd/user/agent-cpu.timer",
  ],
  [
    "not-mac",
    "tools/agent-cpu/agent-cpu.timer",
    ".config/systemd/user/timers.target.wants/agent-cpu.timer",
  ],

  // --- cocoindex-code (declarative global settings = no interactive `ccc init`) ---
  [
    "all",
    "config/cocoindex/global_settings.yml",
    ".cocoindex_code/global_settings.yml",
  ],
  [
    "wsl",
    "config/cocoindex/repo-retrieve-rerank.socket.wsl",
    ".config/systemd/user/repo-retrieve-rerank.socket",
  ],
  [
    "wsl",
    "config/cocoindex/repo-retrieve-rerank.service.wsl",
    ".config/systemd/user/repo-retrieve-rerank.service",
  ],
  [
    "wsl",
    "config/wsl/wsl-capacity-recover.service.wsl",
    ".config/systemd/user/wsl-capacity-recover.service",
  ],
  [
    "wsl",
    "config/wsl/wsl-capacity-recover.timer.wsl",
    ".config/systemd/user/wsl-capacity-recover.timer",
  ],
  [
    "wsl",
    "config/wsl/guest-capacity-recover.service.wsl",
    ".config/systemd/user/guest-capacity-recover.service",
  ],
  [
    "wsl",
    "config/wsl/guest-capacity-recover.timer.wsl",
    ".config/systemd/user/guest-capacity-recover.timer",
  ],
  [
    "wsl",
    "config/wsl/environment.d/99-zz-wsl-gpu.conf",
    ".config/environment.d/99-zz-wsl-gpu.conf",
  ],

  // --- update steps, process monitor, jj ---
  ["all", "config/topgrade/topgrade.toml", ".config/topgrade.toml"],
  ["all", "config/bottom/bottom.toml", ".config/bottom/bottom.toml"],
  // jj reads every conf.d/*.toml beside its user config; `jj config set --user` writes config.toml
  // (TOOL_OWNED below) — but conf.d when config.toml is missing, hence the empty file (measured).
  ["all", "config/jj/config.toml", ".config/jj/conf.d/dotfiles.toml"],
  // INV-6 requires zero global mise tool rows; this declaration only supplies settings.
  ["all", "config/mise/dotfiles.toml", ".config/mise/conf.d/dotfiles.toml"],

  // --- lazygit (config dir differs by OS) ---
  [
    "mac",
    "config/lazygit/config.yml",
    "Library/Application Support/lazygit/config.yml",
  ],
  ["not-mac", "config/lazygit/config.yml", ".config/lazygit/config.yml"],

  // --- karabiner (whole directory; a real one is moved aside only under --force) ---
  ["mac", "config/karabiner", ".config/karabiner"],

  // --- smart-open receiver (macOS: the machine you sit at; opens URLs forwarded from remote `o`) ---
  [
    "mac",
    "tools/smart-open/smart-open-receiver.plist.mac",
    "Library/LaunchAgents/dotfiles.smart-open-receiver.plist",
  ],
];

// WSL system config under /etc: needs root, so sudo is attempted only when a link is missing (a
// pull must not re-prompt). Symlinks, not copies: each reader follows links fine.
// .wslconfig is NOT here on purpose: the Windows-side WSL service cannot follow a WSL symlink, so
// it is COPIED by `mise run wsl:wslconfig` (scripts/wsl-wslconfig.ts).
// /etc/wsl.conf is NOT here either: it holds the distro's hostname and default user, which belong
// to the machine (scripts/wsl-distro.ts writes it at creation), never to a shared file.
export const ETC_LINKS: readonly (readonly [string, string, string])[] = [
  // 50- so it applies after the distro's own 10-* drop-ins and before 99-sysctl.conf.
  [
    "config/wsl/sysctl.conf",
    "/etc/sysctl.d/50-dotfiles.conf",
    "sudo sysctl --system",
  ],
  // Lets the newest ssh connection re-bind smart-open's forwarded socket.
  [
    "config/wsl/sshd-dotfiles.conf",
    "/etc/ssh/sshd_config.d/50-dotfiles.conf",
    "sudo systemctl reload ssh",
  ],
];

// Retired destinations: links that still RESOLVE but must not exist (the dangling prune cannot see
// them). Until 2026-09-13 three .ts CLIs were hand-symlinked into ~/.local/bin; they are now
// package.json `bin` entries that `bun link` (mise run deps) installs into ~/.bun/bin.
export const RETIRED = [
  // Private agx file watches were replaced by the public refresh timer.
  ".config/systemd/user/agx-doctor.path",
  ".config/systemd/user/default.target.wants/agx-doctor.path",
  // Previously linked to scripts/bun-exec.sh; core Bun is now Homebrew on every OS.
  ".local/bin/bun",
  // Linked until 2026-10-06; the tools WRITE these (measured), so they became TOOL_OWNED.
  ".gitconfig",
  ".config/jj/config.toml",
  ".local/bin/repo-search",
  ".local/bin/agent-resource-run",
  ".local/bin/serena-foreground",
  // Linked until SL3 (2026-10-08); statusLine.command now runs the tools/statusline bin.
  ".claude/statusline-command.ts",
] as const;

// Tool-owned: files a tool rewrites on command (`git config --global`, `jj config set --user`),
// so they must be REAL machine-local files, never links into the repo — the repo's half rides in a
// read-only path above (INV-8: data flows one way). Created empty when missing; never edited.
// Measured 2026-10-06 in a throwaway HOME: with a link here, both commands rewrote the repo file
// and kept the link; with the layout above, both wrote only this file.
export const TOOL_OWNED = [".gitconfig", ".config/jj/config.toml"] as const;

// ── the rest of the registry: every surface that is not a plain link ─────────────────────────────

export type Kind =
  | "link"
  | "etc-link"
  | "rendered"
  | "tool-owned"
  | "fan-out"
  | "applied"
  | "in-place"
  | "machine-local";

/** One configuration surface. `sources` are repo-relative (a directory covers what is under it);
 * `deployed` is where the consumer reads it (~ = $HOME); `verify` is the command whose failure
 * means this surface is wrong, or "none" — a stated gap, never an omission. */
export type Surface = {
  readonly kind: Kind;
  readonly when: When;
  readonly sources: readonly string[];
  readonly deployed: string;
  readonly consumer: string;
  readonly writer: string;
  readonly verify: string;
};

/** The rendered half of $HOME: render-home.ts writes exactly these (home-relative), nothing else. */
export const RENDERED = [
  {
    dest: ".config/dotfiles/role.env",
    inputs: ["config/roles/roles.toml", "scripts/config-registry.ts"],
    machine: "hostname selects a declared role",
    consumer: "shell profiles",
    when: "all",
  },
  {
    dest: ".config/environment.d/60-dotfiles-role.conf",
    inputs: ["config/roles/roles.toml", "scripts/config-registry.ts"],
    machine: "hostname selects a declared role",
    consumer: "systemd user manager",
    when: "not-mac",
  },
  {
    dest: ".config/dotfiles/brew-prefix",
    inputs: ["scripts/config-registry.ts"],
    machine:
      "OS and hostname; home-relative prefixes expand against the target HOME",
    consumer: "zshenv, zprofile, bashrc (quiet Homebrew PATH delivery)",
    when: "all",
  },
  {
    dest: ".claude/settings.json",
    inputs: [
      "agents/claude/settings.json",
      "config/zsh/timezone",
      "agents/hooks/hooks.toml",
      "agents/hooks/slots.toml",
    ],
    machine:
      "~/.claude/settings.private.json + Claude Code's deployed modelSettings",
    consumer:
      "Claude Code (user settings: hooks, permissions, autoMode, env.TZ)",
    when: "all",
  },
  {
    dest: ".codex/hooks.json",
    inputs: [
      "agents/codex/hooks.json",
      "agents/hooks/hooks.toml",
      "agents/hooks/slots.toml",
    ],
    machine: "",
    consumer: "Codex (user hooks)",
    when: "all",
  },
  {
    dest: ".claude/CLAUDE.md",
    inputs: ["agents/claude/CLAUDE.md", "agents/agx/agx.toml"],
    machine: "",
    consumer: "Claude Code (user memory, read at session start)",
    when: "all",
  },
] as const;

export function renderedForPlatform(isLinux: boolean) {
  return RENDERED.filter((r) => r.when === "all" || isLinux);
}

export function roleSystemdEnvironment(cap: number | ""): string {
  return cap === "" ? "" : `TOKIO_WORKER_THREADS=${cap}\n`;
}

const DOCTOR = "mise run doctor";

/** Surfaces with no row in the link tables above. */
const OTHER: readonly Surface[] = [
  {
    kind: "applied",
    when: "all",
    sources: ["config/cocoindex/ccc-entry"],
    deployed:
      "~/.local/bin/ccc (owned entry), ~/.local/bin/ccc-backend (uv backend link)",
    consumer: "ccc clients and rr index",
    writer:
      "mise run cc:install-mcp installs the entry after uv tool installation",
    verify: "bun test tools/repo-retrieve/tests/ccc-entry.test.ts",
  },
  {
    kind: "applied",
    when: "not-mac",
    sources: ["config/cocoindex/ccc-daemon.service.wsl"],
    deployed:
      "~/.config/systemd/user/ccc-daemon.service (real file), default.target.wants",
    consumer: "systemd user manager",
    writer: "mise run link:dots copies the declaration and enables the unit",
    verify: `${DOCTOR} (ccc-daemon)`,
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["config/cocoindex/db-root", "config/cocoindex/ccc_db_mapping.py"],
    deployed:
      "the checkout: config/zsh/zshenv (client COCOINDEX_CODE_DB_PATH_MAPPING), ccc-daemon-launch.py (daemon) and disk-reclaim's ccc-index-db target read config/cocoindex/db-root directly",
    consumer:
      "ccc clients, the supervised ccc daemon, tools/disk-reclaim ccc-index-db",
    writer:
      "human, in the repo; the index DB root, relative to $HOME, outside ~/.cache (disk-reclaim treats that as deletable)",
    verify: "bun test scripts/tests/ccc-db-location.test.ts",
  },
  {
    kind: "fan-out",
    when: "all",
    sources: ["agents/skills", "agents/commands", "agents/codex/AGENTS.md"],
    deployed:
      "Claude copies under ~/.claude/skills/*; Codex copies under ~/.agents/skills/*; commands and Codex guidance links",
    consumer: "Claude Code, Codex, Antigravity",
    writer:
      "human, in the repo; skills:sync copy-installs in-house skills for Claude Code and Codex and uninstalls the retired dotfiles plugin; agents:link links commands and Codex guidance; skills:add/sync install declared vendors",
    verify: `${DOCTOR} (skills)`,
  },
  {
    kind: "applied",
    when: "all",
    sources: [".mcp.json"],
    deployed: "Claude Code (user scope) and Codex managed MCP tables",
    consumer: "Claude Code, Codex",
    writer:
      "human, in the repo; mise run cc:install-mcp applies Claude then codex:config converges Codex",
    verify: `${DOCTOR} (mcp, codex-config)`,
  },
  {
    kind: "applied",
    when: "all",
    sources: ["agents/codex/app-server.toml"],
    deployed: "the Codex app-server daemon's remote-control setting",
    consumer: "Codex app-server (ChatGPT mobile app)",
    writer: "human, in the repo; mise run codex:remote-control converges",
    verify: `${DOCTOR} (codex-remote)`,
  },
  {
    kind: "applied",
    when: "all",
    sources: ["agents/codex/config.declared.toml"],
    deployed:
      "the Codex-owned ~/.codex/config.toml model limits, workspace-write network setting, and managed MCP tables",
    consumer: "Codex workers using workspace-write sandbox",
    writer:
      "human, in the repo; mise run codex:config converges model_context_window, model_auto_compact_token_limit, sandbox_workspace_write.network_access, and .mcp.json MCP entries",
    verify: `${DOCTOR} (codex-config)`,
  },
  {
    kind: "applied",
    when: "wsl",
    sources: ["agents/codex/runtime.toml", "agents/codex/codex-runtime.ts"],
    deployed:
      "Windows Codex CLI runtime configuration and WSL launch integration (rendered into the Windows-readable target by codex:runtime)",
    consumer: "Windows Codex CLI launched from WSL",
    writer:
      "human, in the repo; mise run codex:runtime deploys the declared runtime without a second provider policy",
    verify: "mise run codex:runtime:check",
  },
  {
    kind: "applied",
    when: "wsl",
    sources: ["scripts/wsl-host-pressure.ts", "scripts/wsl-keepalive.ts"],
    deployed:
      "r99 Windows Task Scheduler task dotfiles-wsl-host-pressure-r99 and %LOCALAPPDATA%\\dotfiles-wsl-host-pressure\\sample.ps1 / pressure.jsonl",
    consumer:
      "Windows host WSL pressure diagnostics; operator reads the JSONL tail over SSH",
    writer:
      "human, in the repo; mise run wsl:keepalive installs the recorder alongside managed WSL keepalive tasks",
    verify: "mise run wsl:keepalive -- --pressure-only --check",
  },
  {
    kind: "applied",
    when: "all",
    sources: [
      "Brewfile",
      "Brewfile.core",
      "Brewfile.ondemand",
      "tools/tool-tiers/src/tool-commands.tsv",
      "tools/tool-tiers/src/command-routes.tsv",
    ],
    deployed:
      "Homebrew formulas and casks; core/on-demand tier declarations, the shared formula-to-command map, and the routes a missing command's hint names instead of installing it",
    consumer: "every shell, tool lookup, and doctor",
    writer:
      "human, in the repo; brew bundle --file=Brewfile installs the union",
    verify: `${DOCTOR} (brew, brew-ondemand, core-tools) · mise run tools:audit`,
  },
  {
    kind: "applied",
    when: "all",
    sources: ["package.json"],
    deployed: "node_modules, and ~/.bun/bin for the `bin` commands",
    consumer: "this repo's scripts; PATH commands (rr, agent-resource-run, …)",
    writer: "human, in the repo; mise run deps installs",
    verify: `${DOCTOR} (deps, bins)`,
  },
  {
    kind: "applied",
    when: "linux",
    sources: ["agents/reason-network/install.ts"],
    deployed:
      "~/.local/bin/reason-network on first install; thereafter upstream updates",
    consumer: "Reason Network callers on PATH",
    writer:
      "mise run reason-network:install on first install; Reason Network updater thereafter",
    verify: "mise run reason-network:check",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["bunfig.toml"],
    deployed: "the checkout",
    consumer:
      "every `bun test` run from the repo root (preload tools/shared/src/test-tmp.ts: per-process TMPDIR)",
    writer: "human, in the repo",
    verify: "mise run lint:bun (scripts/lint-tmp-leaks.ts)",
  },
  {
    kind: "in-place",
    when: "all",
    sources: [
      "scripts/package.json",
      "config/obsidian/package.json",
      "tools/shared/package.json",
      "tools/smart-open/package.json",
      "tools/smart-copy/package.json",
      "tools/repo-retrieve/package.json",
      "tools/agent-resource-run/package.json",
      "tools/disk-reclaim/package.json",
      "tools/storage-headroom/package.json",
      "tools/prompt-archive/package.json",
      "tools/preset/package.json",
      "tools/detect-japanese/package.json",
      "tools/statusline/package.json",
      "tools/serena-foreground/package.json",
      "tools/tool-tiers/package.json",
      "tools/coredev/package.json",
      "tools/herdr-btm/package.json",
      "tools/herdr-projector/package.json",
      "tools/agent-cpu/package.json",
      "tools/secrets-push/package.json",
      "tools/sui-keystore-merge/package.json",
      "tools/baseline/package.json",
      "tools/codex-thread-copy/package.json",
      "tools/skill-check/package.json",
      "agents/claude/package.json",
      "agents/codex/package.json",
      "agents/goal-kernel/package.json",
      "agents/models/package.json",
      "agents/research-control/package.json",
      "config/android/package.json",
      "config/cocoindex/package.json",
      "scripts/fresh-machine/package.json",
      "config/macos/package.json",
      "agents/reason-network/package.json",
      "config/wsl/package.json",
    ],
    deployed: "the checkout",
    consumer:
      "Bun package metadata of scripts, Obsidian, tools and agent/topic code (`#` aliases, `@dotfiles/*` workspace links; each CLI reads its own version)",
    writer: "human, in the repo",
    verify: "mise run lint:ts · typecheck",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["tools/smart-copy/tool.toml", "tools/skill-check/tool.toml"],
    deployed: "the checkout",
    consumer:
      "scripts/lint-tool-declarations.ts (bins, README row, registry, zsh fragment list, probe task, consumers), scripts/lint-zsh.ts, scripts/tool-probe.ts and the doctor smart-copy check; contract in tools/README.md",
    writer: "human, in the repo",
    verify: "mise run lint:tool-declarations",
  },
  {
    kind: "applied",
    when: "mac",
    sources: ["config/macos/defaults.ts"],
    deployed: "macOS defaults domains",
    consumer: "macOS",
    writer: "human, in the repo; mise run mac:defaults writes",
    verify: "none",
  },
  {
    kind: "applied",
    when: "mac",
    sources: ["config/iterm2"],
    deployed: "iTerm2's custom preferences folder (points at the repo)",
    consumer: "iTerm2",
    writer:
      "iTerm2 itself when 'save changes' is on (an editor, like a GUI), else human",
    verify: `${DOCTOR} (iterm2)`,
  },
  {
    kind: "applied",
    when: "mac",
    sources: ["config/obsidian/app.json", "config/obsidian/plugins.json"],
    deployed: "each registered vault's .obsidian/",
    consumer: "Obsidian",
    writer: "human, in the repo; mise run mac:obsidian merges",
    verify: "none",
  },
  {
    kind: "applied",
    when: "mac",
    sources: ["config/obsidian/open-remote.ts"],
    deployed: "~/.obsidian-remote/vaults/<name>--<path-tail>/.obsidian/",
    consumer: "Obsidian Remote SSH",
    writer:
      "config/obsidian/open-remote.ts after smart-open SSH vouch; plugin owns subsequent runtime state",
    verify: "bun test tools/smart-open config/obsidian",
  },
  {
    kind: "applied",
    when: "mac",
    sources: ["config/obsidian/local-plugins/doc-view/manifest.json"],
    deployed:
      "each registered vault's .obsidian/plugins/doc-view/ (staged directory swap)",
    consumer: "Obsidian",
    writer:
      "human, in the repo; config/obsidian/apply.ts copies via mise run mac:obsidian",
    verify: "bun test config/obsidian/apply.test.ts",
  },
  {
    kind: "applied",
    when: "mac",
    sources: ["config/edge/policy.plist.mac"],
    deployed: "/Library/Managed Preferences (COPY, sudo)",
    consumer: "Microsoft Edge",
    writer: "human, in the repo; mise run edge:policy copies",
    verify: `${DOCTOR} (edge-policy)`,
  },
  {
    kind: "applied",
    when: "wsl",
    sources: ["config/wsl/wslconfig.win"],
    deployed:
      "%USERPROFILE%\\.wslconfig (COPY: Windows cannot follow a WSL link)",
    consumer: "the Windows WSL service",
    writer: "human, in the repo; mise run wsl:wslconfig copies",
    verify: `${DOCTOR} (wslconfig)`,
  },
  {
    kind: "applied",
    when: "wsl",
    sources: ["config/wsl/gdrive.fstab"],
    deployed: "/etc/fstab (drvfs G: mounted at /mnt/g)",
    consumer: "WSL2 mount initialization",
    writer: "human, in the repo; mise run wsl:drive-mount installs the entry",
    verify: `${DOCTOR} (google-drive)`,
  },
  {
    kind: "applied",
    when: "wsl",
    sources: [
      "config/wsl/dotfiles-fstrim.service.wsl",
      "config/wsl/dotfiles-dropcache.service.wsl",
      "config/wsl/dotfiles-root-levers.sudoers",
    ],
    deployed: "/etc/systemd/system and /etc/sudoers.d (installed with sudo)",
    consumer:
      "disk-reclaim fstrim and wsl-capacity-recover cache drop; start only the declared oneshot units",
    writer:
      "human, in the repo; mise run wsl:install-root-levers installs once",
    verify: "mise run wsl:root-levers:doctor",
  },
  {
    kind: "applied",
    when: "wsl",
    sources: ["config/wsl/winget.win.json"],
    deployed: "the Windows host's winget packages",
    consumer: "winget",
    writer:
      "mise run wsl:winget:dump CAPTURES the host into it (an explicit import, reviewed as a diff); wsl:winget:restore applies",
    verify: "none",
  },
  {
    kind: "applied",
    when: "linux",
    sources: ["config/wsl/sshd-dotfiles.conf"],
    deployed:
      "/etc/ssh/sshd_config.d/50-dotfiles.conf (COPY by linux:init, sudo)",
    consumer: "sshd",
    writer:
      "human, in the repo; mise run linux:init installs where sudo is ours",
    verify: "mise run doctor:remote (smart-open)",
  },
  {
    kind: "in-place",
    when: "all",
    sources: [
      "config/zsh/aliases.zsh",
      "config/zsh/mac.zsh",
      "config/zsh/wsl.zsh",
    ],
    deployed:
      "the checkout (sheldon sources aliases.zsh; it sources the OS file)",
    consumer: "interactive zsh",
    writer: "human, in the repo",
    verify: "mise run test:zsh · lint:zsh",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["config/tmux/clipboard.conf"],
    deployed: "the checkout (tmux.conf source-file)",
    consumer: "tmux",
    writer: "human, in the repo",
    verify: "none",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["config/zsh/timezone"],
    deployed:
      "the checkout (zshenv, bashrc), rendered into Claude Code's env.TZ",
    consumer: "every shell, Claude Code, doctor:remote",
    writer: "human, in the repo",
    verify: `${DOCTOR} (rendered) · mise run doctor:remote (time-zone)`,
  },
  {
    kind: "in-place",
    when: "all",
    sources: [
      "agents/hooks/storage-headroom.toml",
      "agents/hooks/model-floor.toml",
      "agents/hooks/reply-language.toml",
    ],
    deployed: "the checkout, via ~/.agents/hooks",
    consumer:
      "the storage-headroom, model-floor, and reply-rules hooks (Claude Code, Codex)",
    writer: "human, in the repo",
    verify: "mise run test:hooks",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["agents/models/releases.toml"],
    deployed: "the checkout",
    consumer: "mise run models:audit (check-releases.ts)",
    writer: "human, in the repo",
    verify: "mise run models:audit",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["tools/agent-resource-run/resource-policy.toml"],
    deployed: "the checkout",
    consumer: "agent-resource-run (admission)",
    writer: "human, in the repo",
    verify: "mise run test:resource-control",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["agx.toml"],
    deployed: "the checkout",
    consumer:
      "agx ws add (readiness), rm / gc (trunk), and gc (regenerable caches)",
    writer: "human, in the repo",
    verify: "agx-ws --help",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["tools/disk-reclaim/reclaim.toml"],
    deployed: "the checkout",
    consumer: "disk-reclaim",
    writer: "human, in the repo",
    verify: "bun test tools/disk-reclaim",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["tools/repo-retrieve/retrieval.toml"],
    deployed: "the checkout",
    consumer: "rr / repo-retrieve and its search gate",
    writer: "human, in the repo",
    verify: "mise run test:retrieval-control",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["standard-presets/consumers.toml"],
    deployed: "the checkout",
    consumer: "scripts/land.ts shared-surface consumer commit gates",
    writer: "human, in the repo",
    verify: "bun test scripts/tests/consumer-gate.test.ts",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["agents/skills.thirdparty.toml"],
    deployed: "the checkout",
    consumer: "skills:add, skills:sync, skills-doctor and provenance lints",
    writer:
      "scripts/vendor-skill.ts (skills:add) appends after install; skills:sync is read-only",
    verify: `${DOCTOR} (skills)`,
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["agents/skills-listing-budget.json"],
    deployed: "the checkout",
    consumer: "mise run lint:skills-floor",
    writer: "human, in the repo (a ratchet)",
    verify: "mise run lint:skills-floor",
  },
  {
    kind: "in-place",
    when: "all",
    sources: ["standard-presets", ".oxlintrc.json"],
    deployed: "the checkout (root config extends the hand-written preset)",
    consumer:
      "preset CLI and per-language configuration consumers; bun lint (mise run lint:ts)",
    writer:
      "standard-presets/typescript/.oxlintrc.json owns the shared lint config; root extends it locally; consumers receive committed copies",
    verify: "bun test standard-presets",
  },
  {
    kind: "in-place",
    when: "all",
    sources: [
      ".oxfmtrc.json",
      ".rumdl.toml",
      "tsconfig.json",
      "mise.toml",
      "mise",
      "knip.jsonc",
      "scripts/lint/knip-exceptions.toml",
      "scripts/lint/test-reach-exceptions.toml",
      "scripts/lint/test-known-red.toml",
    ],
    deployed: "the checkout",
    consumer:
      "bun fmt, bun lint, rumdl, bun check, mise, knip, lint:test-reach, scripts/test-units.ts",
    writer: "human, in the repo",
    verify:
      "mise run fmt:check · lint:md · typecheck · mise tasks · lint:knip · lint:test-reach · bun test ./scripts/tests/test-units.test.ts",
  },
  {
    kind: "in-place",
    when: "all",
    sources: [".claude/settings.json"],
    deployed: "the checkout (project scope)",
    consumer: "Claude Code inside this repo (denies git: jj only)",
    writer: "human, in the repo",
    verify: "none",
  },
  {
    kind: "in-place",
    when: "all",
    sources: [".cocoindex_code/settings.yml"],
    deployed:
      "the checkout (the index DB itself lives in ~/.cache, see config/zsh/zshenv)",
    consumer:
      "ccc daemon (what to index) and the search-route gate (an operational ccc repo)",
    writer: "human, in the repo",
    verify: "none",
  },
  {
    kind: "in-place",
    when: "all",
    sources: [".vscode/settings.json"],
    deployed: "the checkout (workspace scope)",
    consumer: "VS Code",
    writer:
      "human, in the repo (VS Code's settings UI writes it too: an editor)",
    verify: "none",
  },
  {
    kind: "machine-local",
    when: "all",
    sources: [],
    deployed: "~/.claude/settings.private.json",
    consumer: "render-home.ts (merged into ~/.claude/settings.json)",
    writer: "the human on that machine (autoMode and other private rules)",
    verify: `${DOCTOR} (rendered: unreadable JSON is FATAL)`,
  },
  {
    kind: "machine-local",
    when: "all",
    sources: [],
    deployed: "~/.ssh/config.local",
    consumer: "ssh (Included first by config/ssh/config)",
    writer:
      "the human on that machine (the host inventory never enters the public repo)",
    verify: "mise run doctor:remote (reach)",
  },
];

const topic = (src: string): string => src.split("/")[0] ?? src;

/** Every surface: the link tables expanded with their kind's defaults, then the rest. */
export function surfaces(): Surface[] {
  const links = LINKS.map(([when, src, dst]): Surface =>
    Object.assign(
      {
        kind: "link",
        when,
        sources: src.startsWith("@google-drive/") ? [] : [src],
        deployed: `~/${dst}`,
        consumer: src.startsWith("@google-drive/")
          ? "Google Drive"
          : topic(src),
        writer: "human, in the repo",
        verify: src.startsWith("@google-drive/")
          ? `${DOCTOR} (google-drive)`
          : `${DOCTOR} (links)`,
      } satisfies Surface,
      src === "agents/agx/agx.toml"
        ? { consumer: "agx-worker", verify: "agx worker check" }
        : {},
      src === "config/mise/dotfiles.toml"
        ? { verify: "mise run test:mise-scope" }
        : {},
      src === "tools/statusline/statusline-sampler.plist"
        ? {
            consumer: "launchd user agent",
            verify: `${DOCTOR} (links, statusline-owners)`,
          }
        : {},
    ),
  );
  const attach: Surface = {
    kind: "link",
    when: "all",
    sources: ["config/ssh/smart-open-attach.conf"],
    deployed: "~/.ssh/config.d/smart-open-attach.conf (OpenSSH >= 9.9 only)",
    consumer: "ssh (smart-open forward on attach)",
    writer: "human, in the repo",
    verify: `${DOCTOR} (links, smart-open)`,
  };
  const etc = ETC_LINKS.map(([src, dst, apply]): Surface => ({
    kind: "etc-link",
    when: "wsl",
    sources: [src],
    deployed: `${dst} (then: ${apply})`,
    consumer: topic(src),
    writer: "human, in the repo",
    verify: `${DOCTOR} (links)`,
  }));
  const rendered = RENDERED.map((r): Surface => ({
    kind: "rendered",
    when: r.when,
    sources: r.inputs,
    deployed: `~/${r.dest}${r.machine === "" ? "" : ` (+ ${r.machine})`}`,
    consumer: r.consumer,
    writer:
      r.dest === ".claude/settings.json"
        ? "scripts/render-home.ts (mise run link:dots); Claude Code (modelSettings)"
        : "scripts/render-home.ts (mise run link:dots)",
    verify: `${DOCTOR} (rendered) · lint:one-writer`,
  }));
  const tool = TOOL_OWNED.map((p): Surface => ({
    kind: "tool-owned",
    when: "all",
    sources: [],
    deployed: `~/${p}`,
    consumer: p.includes("jj") ? "jj" : "git",
    writer: p.includes("jj")
      ? "`jj config set --user` (the repo's half: config/jj/config.toml in conf.d)"
      : "`git config --global`, gh, git-lfs (the repo's half: config/git/gitconfig in ~/.config/git)",
    verify: "mise run link:dots -- --check",
  }));
  return [...links, attach, ...etc, ...rendered, ...tool, ...OTHER];
}

/** Repo-relative source of a declared unit or plist, by file name. A unit lives beside the
 * tool it runs (tools/<name>/, agx/), so callers ask the table instead of assuming a directory. */
export function unitSource(name: string): string | undefined {
  // undefined = the table declares no such unit. This file is import-free data (a render input),
  // so absence is a value here; link-dots.ts turns it into its own reported error.
  return LINKS.find(([, source]) => source.endsWith(`/${name}`))?.[1];
}
