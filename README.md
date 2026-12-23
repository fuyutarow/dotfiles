# Dotfiles

Reason Network is bootstrapped on Linux x86_64 with `mise run reason-network:install`.
The first install verifies the release archive and binary; subsequent runs preserve any
existing executable on PATH, including upstream updates. `mise run reason-network:check`
checks that the executable on PATH runs. Upstream auto-update remains enabled by default.

知者不惑，仁者不憂，勇者不懼。

> **Dotfiles for the agent era.** One repo configures both my machines (macOS + WSL2) _and_ my AI
> coding agents — Claude Code, Codex, Gemini — from a single source, on a shell that refuses to
> destroy files silently. Topic-first: one tool owns one directory; OS differences live inside it.

macOS + WSL2 · one history since 2017 · plain `ln -sfn` symlinks, no templating layer — you can read exactly what links where.

## What makes it different

Most dotfiles configure a shell. Two things here are less usual:

- **Your coding agent is a first-class topic, not an afterthought.** `agents/` sits beside `config/zsh/`
  and `config/git/`. `mise run skills:sync` installs in-house skills as Claude's `dotfiles:<name>` plugin
  and Codex copies; `mise run agents:link` links slash-commands and Codex guidance. It never
  links `agents/skills` into a tool directory. `agents/skills/` contains in-house skills only.
  Third-party source/name pairs live in [`agents/skills.thirdparty.toml`](agents/skills.thirdparty.toml) and
  `mise run skills:sync` installs them into tool-owned global directories. The authored skills —
  `linting-prose`, `systematizing-knowledge`, `wiring-repositories`, … — are in
  the [full index](agents/skills/). One `.mcp.json` supplies both Claude and Codex.
  Three narrow **Stop-hook gates** (exit 2) block the agent before it hands you bad work: a
  garbled/mis-serialized tool call, a self-congratulatory "PASS" with no evidence, and accidental
  Japanese/English word-salad in the output.

- **The shell fails loudly, on purpose — because silent success is how an agent corrupts your tree.**
  `cp` / `mv` are guarded functions that **abort with a non-zero exit** when they would overwrite a
  file — they name the conflict and point you at `cpf` / `mvf` to force it. The usual silent
  no-clobber (`cp -n`) exits `0`, fooling a caller — _especially an LLM agent_ — into thinking a copy
  happened when the file was dropped. (`rm` is disabled in favor of `rip`, a trashcan `rm`; that half
  is ordinary hygiene — the overwrite guard is the uncommon part.) `git checkout` is disabled the
  same way, for the reason it was split upstream: one verb does branch-switch, file-restore, and
  branch-creation duty at once, so a typo does something else plausible instead of erroring — the
  guard names which one you meant and points at `git switch` or `git restore`. `ssh` is guarded too, for a
  different failure: a link that dies mid-session never delivers the remote TUI's disable
  sequences, so the terminal keeps reporting input as escapes — mouse motion _and_, separately,
  Kitty-protocol key events — and stays on the alternate screen. The shell re-asserts a
  known-good terminal state before every prompt — by **writing** it
  blind, never by querying the terminal, because a query there can hang the shell. `fixterm` is
  the manual sledgehammer.

## Feedback register

Retrospectives live in [`~/Workspace/retrospectives/register.toml`](~/Workspace/retrospectives/register.toml). Write new retrospectives there and search the register before acting on new owner feedback.

Landing consumer roots are declared in `standard-presets/consumers.toml` relative to the host home,
for example `~/Workspace/firedancer`. The landing gate expands these paths at runtime and
fails with the resolved path and a clone command when a consumer is missing.

## Toolbox

A curated modern-CLI stack, aliased for a terse daily grammar. Run `hhh` for the full annotated
cheat sheet.

| Replaces | Tool      | Alias         | What you get                                           |
| -------- | --------- | ------------- | ------------------------------------------------------ |
| `ls`     | eza       | `l` `ll` `la` | git-aware colorized listing; `lt` tree, `lll` by mtime |
| `cat`    | bat       | `p`           | syntax-highlighted pager                               |
| `grep`   | ripgrep   | `gr`          | fast, gitignore-aware code search                      |
| `find`   | fd        | `f`           | intuitive file finder (`ff <ext>` bats the matches)    |
| `cd`     | zoxide    | `,` `,,`      | frecency jumping — the comma is the navigation grammar |
| `du`     | dust      | `du2`         | tree-view disk usage by size                           |
| `ps`     | procs     | —             | colored, searchable process tree (run by name)         |
| `diff`   | git-delta | `diff`        | syntax-highlighted diffs + git pager                   |
| `Ctrl+R` | atuin     | `Ctrl+R`      | SQLite-backed searchable history                       |
| `man`    | tldr      | `h <cmd>`     | example-first help                                     |

Plus: **lazygit** (`lg`, with `Ctrl+A` AI commit messages) · **tmux** (`t2`–`t6` spin up an N-pane
session in one keystroke) · **cross-OS clipboard** (`c`, `pp` = view+copy, `pwdc`, `q`, `/quote`; all run
`smart-copy`, which feeds the terminal by OSC-52 _and_ this machine's clipboard every time; `mise run
doctor:clipboard` proves a copy round-trips) · **bun** · **direnv** · **mise** · a linted LaTeX build
(`x` / `xx`).

Install tier follows when a tool is needed; OS guards remain in the Brewfiles:

| Tier             | Declaration             | Use                                                                                                         |
| ---------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| core             | `Brewfile.core`         | Installed on every box; missing commands point to `mise run install:tools`.                                 |
| on-demand        | `Brewfile.ondemand`     | Install a missing formula on first need with `mise run tool:get <cmd>`; casks use `mise run install:tools`. |
| repo `mise.toml` | that repo's `mise.toml` | Run `mise install` in that repo.                                                                            |
| `uvx` / `bunx`   | no Brewfile declaration | Run the one-shot CLI through `uvx` or `bunx`.                                                               |

`mise run tool:which <cmd>` reports the declaration tier and formula. The root `Brewfile` is the
union of core and on-demand entries for full Homebrew Bundle installs.
For large research-store objects, `git-lfs` is on-demand: check it with
`mise run tool:which git-lfs`, then install it with `mise run tool:get git-lfs`. In the repo that
needs LFS, run `git lfs install --local` so the setup stays repo-local.

`mise run` installs the Bun version `mise.toml` pins when it is missing, so a task always runs on it.
Root `package.json` → `engines.bun` is the minimum for every other Bun that runs a hook or a bin.
The owner chose the exact house pin `bun = "1.5.0"` on 2026-12-23 in `mise.toml`;
`mise.lock` records the same version. Raise this pin deliberately: `mise-contract`
requires consumers' `[tools].bun` to match it exactly. During migration, the previous
house values `"1.4"` and `"1.4.3"` emit a warning naming `"1.5.0"` and `mise.toml`; all other
mismatches fail. A later change will make them fail after all registered consumers migrate.
`mise run doctor` checks reported versions of PATH, mise-install, and Homebrew binaries,
and names stale binaries and their repair. The TypeScript preset delivers its own
`package.json` engines declaration to consumers. After an upgrade, rebuild the
vendored hook bundle with `mise run vendor:deps`.

## Architecture

Topic-first: one configured tool owns one directory under `config/`; OS variance lives inside it as `*.mac` / `*.wsl`.

```
~/dotfiles/
├── config/      # one directory per configured tool; OS variants live inside as *.mac / *.wsl
│   ├── zsh/         # zshenv (tiny, SSH-safe), zshrc, aliases.zsh (+ IS_MAC/IS_WSL), mac.zsh / wsl.zsh, timezone
│   ├── git/         # gitconfig + local.mac / local.wsl (per-OS include)
│   ├── jj/          # config.toml — Jujutsu user config for every repo (identity, trunk() = alpha, snapshot cap)
│   ├── tmux/        # tmux.conf, clipboard.conf, scripts/ (status bar, layouts)
│   ├── herdr/       # config.toml (agent multiplexer; tmux muscle-memory port)
│   ├── sheldon/     # zsh plugin manager (sources only config/zsh/aliases.zsh)
│   ├── lazygit/     # config.yml + ai-commit.sh
│   ├── mise/        # dotfiles.toml: user-level mise settings (no global tool rows)
│   ├── ssh/         # ssh client config + smart-open attach drop-in
│   ├── cocoindex/   # cocoindex-code (ccc) settings + its capped daemon unit
│   ├── obsidian/    # Obsidian app settings, plugins and vault open/apply scripts
│   ├── roles/       # roles.toml: per-role build settings (tokio threads, rustc wrapper)
│   ├── android/     # Pixel LINE vibration policy: ADB audit/apply script and one-time UI recipe
│   ├── bottom/      # btm system monitor — groups same-named processes so swarm leaks are visible
│   ├── topgrade/    # which update steps `mise run up` runs
│   ├── karabiner/   # keyboard remap (macOS only)
│   ├── macos/       # declarative `defaults write` system settings (macOS only, defaults.ts)
│   ├── iterm2/      # terminal prefs, synced via iTerm2's own custom-folder mechanism (macOS only)
│   ├── edge/        # Microsoft Edge managed policy (macOS only): blocklist + pinned default search; COPIED with sudo by `mise run edge:policy`, checked by doctor
│   └── wsl/         # WSL system config: sysctl, sshd drop-in, .wslconfig (WSL only)
├── agents/      # AI-assistant config: claude/ (statusline, hooks, settings), codex/, commands/, skills/,
│                #   hooks/ (vendor-neutral hooks: hooks.toml wires them into Claude AND Codex),
│                #   agx/ (worker suite config), reason-network/ (messaging install);
│                #   other repos call task helpers through package.json bins instead of skill installation paths
├── tools/       # repo CLIs and libraries, one directory each (release notes in .changes/, generated package.json semver + CHANGELOG.md, src/, tests/); parts import their own dir and tools/shared/
│   ├── repo-retrieve/ # rr: declared query-shape router over ccc / rg / Serena; src/ (CLI, ccc adapters, python helpers), retrieval.toml, tests/
│   ├── smart-copy/  # smart-copy: stdin → the clipboard of the screen you are at, by doing both routes every time (OSC 52 to the terminal + this machine's clipboard tool); decides nothing from SSH_*/HERDR_*
│   ├── smart-open/  # smart-open (`o`/`oo`, git/jj `o`): over ssh/herdr a URL → the client you sit at, a path → its VS Code Remote-SSH; else here; src/receive.ts + launchd plist on mac
│   ├── storage-headroom/ # storage decisions (decide) and read-only headroom CLI; hooks adapt the verdict
│   ├── agent-cpu/   # agent and worker CPU samples for the Herdr display
│   └── shared/      # code several tools import (Bash syntax parsing, hook path resolution, zod, attempt, narrow, typesafe-key, jev-client, sockets, model-orders, worker-env)
├── scripts/     # plumbing — config-registry.ts, link-dots.ts, check-tools.sh, shared tool lookup;
│                #   lint/ (lint data such as test-known-red.toml), fresh-machine/ (fresh-machine image build)
├── standard-presets/ # language presets that consumer repos apply and sync
├── archives/    # retired skills and specs, kept as reference
├── Brewfile.core      # tools needed on every box
├── Brewfile.ondemand  # tools installed when first needed (OS guards stay here)
├── Brewfile           # union used for full Homebrew Bundle installs
├── mise/tasks/  # every task, one file per domain (no justfile)
└── mise.toml    # pinned tools and settings; includes mise/tasks
```

The A-class `agx` and `semlint` suites are Homebrew core tools installed from the shared public tap
(`fuyutarow/tap/agx` and `fuyutarow/tap/semlint`). Their release procedures install an explicit
version and check `agx -V` and `semlint --version` on PATH in every consumer. INV-6 allows no global
mise tool rows.
The minimum versions required by this checkout are declared in `tools/tool-tiers/src/core-floor.ts`.
The semlint floor is 0.2.1; it requires jj 0.46.0 or later. Its commands are `check`, `review`,
`admit`, `ls`, and `view` (`admit` replaced `land`). Configuration uses `semlint.toml` with
`edition = 1` and `.semlint/`; `dx.toml` and `.dx/` are refused.
Post-merge checks them and upgrades only an outdated tap formula; doctor reports the same check.
The agx contracts live in that
repository's [`contract/README.md`](https://github.com/fuyutarow/agx/blob/13b49ebd/contract/README.md).
Dotfiles owns its statusline, hook, and landing integrations.

### Tool installation kinds

There are two tool kinds, with separate install modes:

- **A — operator tools** are called machine-wide by people or agents. Install the pinned root
  package dependencies with `bun install`, then expose its A bins with `bun link`. A machine has
  one installed version of each. Homebrew supplies agx and semlint as described above.
- **B — repository contract tools** are called by a repository's own commit flow or `mise run
  check`, and must work on a fresh clone. Copy their source into each consuming repository; that
  repository pins its copy and updates it with `preset sync <repo>` (repeat `--tool <name>` to
  select tools; use `--check` to check the recorded source). This differs from `mise run preset --
  apply|sync ...`, which manages standard presets. Consumers never symlink
  to or name a dotfiles path, and repository gates never depend on an A tool.

The root `package.json` bin map is the source inventory. Aliases are listed separately so every
bin name has a classification.

| Bin | Kind | Reason |
|---|---|---|
| `baseline` | A | Operator command for inspecting benchmark baselines. |
| `agent-resource-run` | A | People and agents invoke resource-bounded runs across repositories. |
| `gpu-sampler` | A | Machine service and operators use the shared GPU sample. |
| `serena-foreground` | A | Agents invoke the Serena foreground adapter from any repository. |
| `rr` | A | People and agents use the repository query router from any cwd. |
| `repo-retrieve` | A | Alias for the machine-wide `rr` operator. |
| `smart-open` | A | Shell and operators open paths or URLs across repositories. |
| `smart-copy` | A | The one clipboard route: zsh `c`/`pp`/`pwdc`/`q`, the Claude and Codex `/quote` hooks and `codex-thread-copy` copy stdin through it (`mise run doctor:clipboard` reads a copy back). |
| `disk-reclaim` | A | Operators reclaim machine storage. |
| `storage-headroom` | A | Operators inspect machine storage headroom. |
| `prompt-archive` | A | Operators search and manage the machine prompt archive. |
| `statusline` | A | Agent runtime invokes the machine status renderer. |
| `btmp` | A | Operators inspect the herdr backtrace map. |
| `herdr-projector` | A | Operators project herdr session state machine-wide. |
| `agent-cpu` | A | The user service samples agent and worker CPU usage machine-wide. |
| `tool` | A | Operators look up the machine's declared tool tiers. |
| `coredev` | A | Operators manage approved remote core development hosts. |
| `sui-keystore-merge` | A | Operators merge local Sui keystore data. |
| `jj-commit` | B | A consumer repository's commit task runs its pinned commit helper. |
| `jj-push` | B | A consumer repository's push task runs its pinned push helper. |
| `jj-precommit` | B | A consumer repository's commit gate runs its pinned pre-commit helper. |
| `fmt-staged` | B | A consumer repository's staged formatter runs from its own source copy. |
| `mise-contract` | B | A consumer repository checks its own mise task contract. |
| `wiring-check` | B | A consumer repository checks its own repository wiring. |
| `continuation-check` | B | A consumer repository validates its own continuation record. |
| `continuation-checkpoint` | B | A consumer repository checkpoints its own continuation record. |
| `research-docs-check` | B | A consumer repository checks its own research document rules. |
| `tex-oracle` | B | A consumer repository's TeX gate uses its pinned oracle helper. |
| `scope-check` | B | A consumer repository checks its own harness scope. |
| `gate-diagnostics-check` | B | A consumer repository checks its own gate diagnostics. |
| `script-check` | B | A consumer repository validates its own scripts. |
| `skill-check` | B | A consumer repository validates its own skills. |
| `lint-ts-candidate` | B | A consumer repository's TypeScript lint gate uses its pinned checker. |

Each tool change records its release intent in a generated `tools/<name>/.changes/<slug>.md`
file with a descriptive slug, never a version number. `lint:tool-changesets` rejects worker edits
to tool versions and changelogs against the workspace fork point with alpha. Run `mise run changeset -- <tool> <patch|minor|major> "<entry>"`; do not hand-write the file. Tickets do not edit
`package.json` versions or `CHANGELOG.md`. At land, `scripts/land.ts` applies the highest pending
bump per tool, prepends all entries under one new SemVer heading, and removes the changeset files
in the same landed commit. `gate:land` and land validate the file through the same zod schema.
Landing with no changesets leaves tool versions and changelogs alone.

On Linux, `mise run link:dots` also links and enables `gpu-sampler.timer`. It starts
15 seconds after boot and 60 seconds after each run completes. The shared owner in
`tools/shared/src/gpu-sampler.ts` is the only NVIDIA-query caller; every consumer reads
its atomic state file. `mise run doctor` checks timer activity and the service's last
result. See [GPU sampler operations](tools/shared/GPU-SAMPLER.md) for freshness and recovery.

`statusline-sampler.timer` refreshes statusline CPU, memory, storage, jobs, rates,
session discovery and repository state five seconds after each completed sample.
On macOS, `mise run link:dots` loads a fixed-rate five-second launchd agent (which does not overlap its own runs), and `mise run doctor` checks its last exit.
Rendering only reads files and the selected session PIDs under `/proc`.
`agx-doctor.path` refreshes dotfiles diagnostics when agx observations change. `mise run link:dots`
enables the local systemd consumers, and `mise run doctor` checks their activity and latest results.

On Linux, `mise run link:dots` links and enables `ws-gc.timer`, a dotfiles-owned consumer of the
released agx workspace collection interface. `mise run doctor` checks the timer and latest result.
The service uses a Bun wrapper to copy both output streams to the journal and to one file per run in `/ws-gc` (default `~/.local/state/ws-gc`). It retains the newest 48 run files, approximately 48 hours at the hourly cadence; extra manual runs shorten that window. On r99-u26, an observed run was about 0.4 MB (1,401 JSON rows), or roughly 20 MB for 48 runs. The bound is by run count, not bytes. Older files go to the rip graveyard when `rip` is available; otherwise the wrapper removes only its own log files.
The CLI and workspace contract are documented by the agx owner above.

**Single sources of truth** — each fact has one home, so nothing drifts:

- **Every configuration surface** → `scripts/config-registry.ts`: for each one its source, how it
  reaches the machine (link, rendered, tool-owned, applied, in-place, machine-local), its consumer,
  its one writer and its verifier. `mise run config:map` prints it; `mise run lint:config-map` fails
  on a config file in no row. The deploy code reads the same tables.
- **Symlinks** → the registry's `LINKS`, realized by `scripts/link-dots.ts` (OS-aware; a safe mode re-links on every `git pull` via `.githooks/post-merge`).
- **Rendered `$HOME` files** → `scripts/render-home.ts` (called by link-dots; checked by `mise run doctor`). See invariant 8.
- **Tools** → `Brewfile.core` and `Brewfile.ondemand` (`Brewfile` is their install union) · **Tasks** → `mise/tasks/` · **Agent + MCP config** → `agents/` and `.mcp.json`.

## Design — the invariants

The rules that keep the repo coherent. The maintained agent-facing project policy for
Claude and Codex lives in [`AGENTS.md`](AGENTS.md).

1. **Topic-first.** Adding or removing a tool touches exactly one directory plus `scripts/config-registry.ts`.
   No `common` / `mac` / `wsl` bucket directories — OS variance goes _inside_ the tool's directory.
2. **Single source of truth.** Each fact has one home (see _Architecture → Single sources of truth_):
   to change it you edit one file, never many.
3. **OS-neutral.** Shell logic branches on `IS_MAC` / `IS_WSL` (computed once in `config/zsh/aliases.zsh`);
   shared files never hard-code a machine-absolute path.
4. **A quiet `zshenv`.** `config/zsh/zshenv` stays tiny — zsh reads it on _every_ invocation, including
   `ssh host 'cmd'`, so user CLIs in `~/.local/bin` and bun's global bins in `~/.bun/bin`
   (this repo's own `bin` commands) work in non-login SSH shells. It reads the rendered
   `~/.config/dotfiles/brew-prefix` and quietly adds Homebrew bin/sbin and rustup proxies;
   exports `GRAVEYARD` (the variable read by `rm-improved` rip) and `RIP_GRAVEYARD` (used by repo
   tools) under `$XDG_DATA_HOME` or `~/.local/share`. The `rip` function refuses tmpfs/ramfs
   graveyards; linked `environment.d` settings cover systemd user services and `systemd-run --user`.
   Bash SSH shells read the same prefix and export both variables. `brew shellenv` belongs in login
   profiles, never zshenv.
5. **Fail loudly, never silently.** `rm` is disabled; `mv` / `cp` abort on overwrite (see above).
6. **No implicit global toolchain.** A managed tool is reachable where a config _declares_ it,
   or not at all: no global default version for toolchains; the agx and semlint suites are the only
   user-global exceptions described above. There is no second version manager hooking a login
   shell. mise's two delivery paths stay apart — `mise activate` serves interactive shells
   per-directory; the shim directory serves _only_ non-interactive ones (`ssh host 'cmd'`
   never reads `.zshrc`, so it has no other way to reach a declared tool). Merging them puts a
   name like `npm` on every PATH for a tool nothing declared, which then refuses to run.
   `Brewfile.core` declares bun/uv and the other core utilities for every cwd; these are
   Homebrew tools, not global mise versions. Enforced by `mise run test:mise-scope`.
7. **Core dev utilities, everywhere, at once; experiments belong to the repo.** On any machine —
   the Mac, R99, a rented GPU box, a fresh VM — dotfiles' job is to make the core dev utilities
   (brew, herdr, mise, jj, gh, the shell and its aliases, the search/VCS CLIs — `Brewfile.core` — Rust's cargo, and the agent CLIs Claude Code, Codex and Antigravity's agy)
   usable immediately, reachable with `herdr --remote`. **ONE installer: Homebrew**, through
   `brew bundle --file=Brewfile.core` on every OS. Linux defaults to `/home/linuxbrew/.linuxbrew`;
   `scripts/config-registry.ts`'s `LAND_HOSTS` declares `~/.linuxbrew` for no-root hosts such as sol.
   Standard-prefix bottles are preferred; source builds are allowed, including herdr and
   non-standard-prefix dependencies. At a nonstandard Linux prefix, Bun uses its official
   `oven-sh/bun/bun` Homebrew tap release instead of compiling WebKit; Bundle supplies its bunx
   alias. Both providers are Homebrew-managed. Claude Code uses its native self-updating installer.
   On macOS and ordinary Linux, Codex uses its standalone installer. Brewfile.core declares the
   Homebrew CLI only on WSL, where plain `codex` stays native while Windows Desktop remains the
   explicit `codex.exe` through a runtime-owned launcher with a separate Windows config home.
   It is not a portable container image, and
   it never builds an experiment environment: Julia, CUDA, Python and their versions are each
   repo's `mise.toml` (`mise install` in that repo). A machine where an alias is missing is a
   dotfiles bug, not a property of the machine. Entry points: _Setup_ below.
8. **Data flows one way; every file has one writer.** declaration (the repo, hand-written) →
   render (`mise run link:dots`) → deployed (`$HOME`, never edited) → runtime. Nothing flows
   back as data; the only way back is a check (`mise run doctor`, `link:dots --check`).
   - A deployed path is a **link** when it is one declaration verbatim, and **rendered** when it
     is a function of several (`scripts/render-home.ts`: `~/.claude/settings.json` = base +
     private overlay + `config/zsh/timezone` + the hook registry; `~/.codex/hooks.json`;
     `~/.claude/CLAUDE.md` = template + dispatch roster; `~/.config/dotfiles/brew-prefix` = host
     declaration + OS + HOME). A generator never writes INTO a
     hand-written file — `mise run lint:one-writer` fails on registry hooks in a committed vendor
     file or a rendered roster in the CLAUDE.md template.
   - A file a tool rewrites on command is **tool-owned**: a real machine-local file, never a link
     into the repo, with the repo's half in a path the tool only reads (`~/.gitconfig` beside the
     linked `~/.config/git/config`; jj's `config.toml` beside the linked `conf.d/dotfiles.toml`).
     Measured 2026-10-06: through a link, `git config --global` and `jj config set --user` both
     rewrote the repo. Third-party skills are declared in `agents/skills.thirdparty.toml` and
     installed globally with `mise run skills:add`; `mise run skills:sync` installs that set with
     the in-house plugin and Codex copies. Sync removes old links into this checkout. If a global
     skill path still links into another repo, `mise run skills:migrate` copies it into a real
     tool-owned directory before add/sync.
   - A value has one home: the zone name is `config/zsh/timezone`, read by zshenv/bashrc, rendered into
     Claude Code's `env.TZ`, and expected by `doctor:remote`.
   - Remaining human-driven write-through, by design: `sheldon add` (edits `config/sheldon/plugins.toml`,
     measured) and Karabiner's GUI (macOS) are the owner editing the declaration through a tool.
9. **Tools have two kinds and two install modes.** Machine-wide operator tools (A) are installed
   from the pinned root package with `bun install` / `bun link`, one version per machine.
   Repository contract tools (B), used by a repository's commit flow and `mise run check`, are
   copied into that repository and updated with `preset sync <repo>`. A consumer never symlinks to
   or names a dotfiles path; a repository gate never depends on an A tool. The full bin inventory
   and classifications live in _Architecture → Tool installation kinds_.

## Setup

### macOS

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
git clone https://github.com/fuyutarow/dotfiles.git ~/dotfiles
cd ~/dotfiles && brew install mise && mise run mac:init
exec zsh
```

### WSL

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"
git clone https://github.com/fuyutarow/dotfiles.git ~/dotfiles
cd ~/dotfiles && brew install mise && mise run linux:init
exec zsh
```

That is the whole first run. WSL uses the same `linux:init` as every Linux box: it installs
`Brewfile.core` only (on-demand formulas come later through `tool:get` / `install:tools`), runs
the declared deployment, and on WSL enables the WSL user services. At a terminal it asks for the
sudo password once and then does the root steps itself (zsh from apt, the login shell, the `/etc`
links); without a terminal it never waits and prints those commands instead. It ends by printing
what `mise run doctor` still reports, each with its fix. Re-running is safe; updating is
`mise run up`.

On WSL, `Brewfile.core` declares the Homebrew `codex` cask. Install the Windows Codex Desktop
app too, then run `mise run install:ai-clis` from the WSL checkout to deploy explicit `codex.exe`.
The task keeps Claude native to WSL, retains the two distinct config homes, and retires only its
old managed plain-Codex facade. macOS and ordinary Linux retain the standalone Codex installer.
`mise run doctor` verifies both WSL providers and launchers.

The WSL capacity controller runs every minute and reclaims stale `/tmp` directories at 80% inode use, before storage-headroom warns at 85%.

`/etc/wsl.conf` belongs to each distro (hostname, default user) and is not managed here. WSL
automounts Windows drives at `/mnt` by default. Google Drive's virtual `G:` is not found by WSL automount. Run `mise run wsl:drive-mount`
once to install the declared drvfs entry from `config/wsl/gdrive.fstab` into `/etc/fstab`; WSL will mount
it at `/mnt/g` on later distro starts. `mise run doctor` reports when
that mount is absent. If `G:` goes away on the Windows side, the drvfs mount stays behind and
`stat /mnt/g` fails with ENODEV; `link:dots` and `doctor` then print
`sudo umount -l /mnt/g && mise run wsl:drive-mount && sudo mount /mnt/g` (the lazy unmount detaches
the stale mount; `wsl:drive-mount` treats an existing mount point as prepared). `mise run link:dots` declares `~/Google Drive` for the drive root and
discovers the `Personal-Drive` directory under `My Drive` for `~/Personal-Drive`. The discovered
target is cached in an untracked host-specific file under `~/.local/state/dotfiles/`; an existing
valid link seeds the cache on already-deployed hosts. A fresh discovery walks at most six levels
and 15 seconds, printing its bounds before it starts. The Drive account's folder name is never
stored in this repository.

### Throwaway Linux box (rented GPU, fresh VM, container)

dotfiles gives such a box the **core dev utilities** only — `Brewfile.core` (shell, search, VCS,
herdr, mise …) via `brew bundle --file=Brewfile.core`, plus the agent CLIs and the dotfile
links — so it is usable at once and reachable with `herdr --remote`. Verify it from your machine with
`mise run doctor:remote -- <alias>`; `mise run box:init -- <alias> [--gh] [--repo owner/name …]`
runs the bootstrap, the repos' setup and both doctors in one idempotent pass. It does **not** build experiment environments: Julia, CUDA, Python
and their versions belong to each repo's `mise.toml` (`mise install` inside that repo).

Root bootstrap prepares the user and build prerequisites once; Homebrew and bundle run as the
user. On an existing host, run `mise run linux:migrate-brew -- --dry-run`, then
`mise run linux:migrate-brew`. A declared no-root host installs Homebrew into its home-relative
prefix without sudo; longer HOME paths use Homebrew's manual Git checkout layout. Source builds
may take a long time; migration reports elapsed install/build time.
Downloads and source-build scratch use a private `/var/tmp` directory rather than HOME quota.
The installer uses at most two allowed CPUs, with Make/Go worker limits, and streams verbose
progress. Scratch is removed on success and its location is reported on failure.
Brewfile.core selects Bun's official Homebrew tap at nonstandard Linux prefixes; no system
compiler repair is needed for Bun. Other formulas may still build from source.

Migration verifies core command provenance in login and SSH command shells before retiring
legacy downloader links. It checks `/proc` executable links, mapped files and inherited PATHs,
prints deferred links, and leaves them until their jobs/sessions finish. It never deletes mise
installations, including Julia experiment toolchains. Re-run migration later to complete cleanup.
Doctor requires brew and checks core command paths against the host's declared prefix.

`coredev deploy <approved-alias>` is target-owned: it connects to that approved SSH alias, reads
the remote checkout's `scripts/deployment-selection.ts`, and runs the selected existing `mise`
tasks there. The remote checkout is `$DOTFILES` when that remote environment declares it, otherwise
`$HOME/dotfiles`; a missing checkout or transport failure stops without a local fallback. Live
remote support remains limited to an already-prepared host; `coredev` neither clones a checkout nor
copies profiles, credentials, or installers. WSL remains an explicit caller identity in the host
registry, rather than inferred from the machine issuing the command.

```bash
# as root on the box (one line; creates user fuyu, then runs `mise run linux:init` as that user)
curl -fsSL https://raw.githubusercontent.com/fuyutarow/dotfiles/alpha/scripts/bootstrap-linux.sh | bash
# from the Mac: a Host block in ~/.ssh/config.local (never this repo) — `Host <alias> <alias>-code`
# plus `Tag smart-open`, so `o`/`oo` there open on the Mac — then
herdr --remote <alias>
```

`rip` keeps recoverable removals under `$XDG_DATA_HOME/graveyard` (or `~/.local/share/graveyard` when XDG data home is unset), exported by both `config/zsh/zshenv` and `config/zsh/bashrc`. `mise run doctor` evaluates the zshenv declaration, fails if the configured graveyard is RAM-backed or exceeds 10 GiB, and warns separately when a legacy `/tmp/graveyard-<user>` remains. The blind `mise run reclaim` tier purges eligible rip entries after 24 hours.

## Tasks

All repo tasks are defined in `mise/tasks/<domain>.toml` (single task runner — no justfile here):

verify should include `mise run gate:land` for a change that will land in dotfiles.

```bash
mise tasks            # list the tasks a person types; parts (fmt:ts, lint:*, test:*) are hidden but still run by name and as dependencies
mise tasks --hidden   # list every task, parts included
mise run fix          # bun lint --fix, then format
mise run up           # update everything (topgrade)
mise run link:dots    # (re)create symlinks   — scripts/link-dots.ts
mise run tools:audit  # audit CLI toolbox     — scripts/check-tools.sh
mise run tool:which tex-fmt # declaration tier and formula
mise run tool:get tex-fmt  # install a declared formula on first need
mise run doctor       # does this machine realize the repo? (read-only) — scripts/doctor.ts; reports ownerless ref locks in registered repos too
mise run install:tools  # install core + on-demand formulas and casks — Brewfile union
mise run agents:link      # deploy commands + Codex guidance links
mise run skills:sync       # install Claude plugin + Codex copies + declared vendors
```
