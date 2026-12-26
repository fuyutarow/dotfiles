# Dotfiles

_知者不惑，仁者不憂，勇者不懼。_

A new machine takes three lines, the same on a Mac (Apple Silicon), WSL and Linux:

```bash
curl -fsSL https://mise.run | MISE_INSTALL_PATH=/tmp/mise sh
/tmp/mise bootstrap --from https://github.com/fuyutarow/dotfiles.git --from-dir ~/dotfiles
exec zsh
```

| Afterwards                                   | Type                             |
| -------------------------------------------- | -------------------------------- |
| repair the machine, or add what is missing   | `mise bootstrap` in `~/dotfiles` |
| update everything                            | `mise run up`                    |
| see where the machine differs from this repo | `mise run doctor`                |
| see everything else one can type             | `mise tasks`                     |

One repository configures my machines and my coding agents, Claude Code and Codex, on a shell that never destroys a file silently.

## Where a setting belongs

Who changes a value decides where it stands, and it stands there once.

| It holds for            | It stands in                                                                                                  | When that is broken                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| every machine           | here: packages in `mise.toml` and `mise.ondemand.toml`, one folder for each tool in `config/`, agents in `agents/` | `mise run doctor` names the difference    |
| every repository        | [`standard-presets/`](standard-presets/README.md), copied into each                                           | `push` there refuses an edited copy       |
| one repository          | its own `mise.toml` and settings; a difference from the shared ones with its reason                           | `push` there refuses one without a reason |
| one machine, or secrets | that machine alone                                                                                            | lint refuses private words here           |

`mise run config:map` lists every setting: its source, where it goes, who reads it, who writes it and what checks it.

## The shell

`hhh` prints the full cheat sheet.

| Instead of | Type           |                                           |
| ---------- | -------------- | ----------------------------------------- |
| `ls`       | `l` `ll` `la`  | eza; `lt` as a tree, `lll` by time        |
| `cat`      | `p`            | bat                                       |
| `grep`     | `gr`           | ripgrep                                   |
| `find`     | `f`            | fd; `ff <ext>` shows the matches with bat |
| `cd`       | `,` `,,`       | zoxide                                    |
| `du`       | `du2`          | dust                                      |
| `diff`     | `diff`         | delta                                     |
| `man`      | `h <cmd>`      | tldr                                      |
| git        | `lg`           | lazygit; `Ctrl+A` writes the message      |
| copy       | `c` `pp` `pwdc` | to the clipboard of the screen you sit at |

Some commands refuse, because an agent takes silence for success:

- `cp` and `mv` stop with an error instead of overwriting; `cpf` and `mvf` overwrite.
- `rm` is off; `rip` deletes and can bring back.
- `git checkout` is off; `git switch` changes the branch and `git restore` a file.
- After a broken `ssh` the terminal is set right before the next prompt; `fixterm` does it by hand.

A command that is missing says how to get it: `mise run tool:get <cmd>` for one that is installed only when first needed.

## What lies where

```
mise.toml           packages for every machine, tools of this repository
mise.ondemand.toml  packages installed when first needed
mise/tasks/         every task, one file for each domain
config/             one folder for each configured tool; what differs by system is inside it: *.mac, *.wsl
agents/             Claude Code and Codex: hooks, skills, commands, settings
tools/              the programs, one folder for each; tools/repo/ serves this repository alone
standard-presets/   what other repositories copy
archives/           retired skills, for reference
```

## Design — the invariants

[`AGENTS.md`](AGENTS.md) is the policy for agents; other files name these by number (INV-6).

1. **One folder for each tool.** Adding or removing one touches its folder and `tools/repo/config-registry.ts`.
2. **Each fact has one home.** To change it, edit one file.
3. **No system is assumed.** Shell code asks `IS_MAC` and `IS_WSL`; shared files name no absolute path of a machine.
4. **`zshenv` is small and silent.** zsh reads it for every command, also for `ssh host 'cmd'`: it sets the PATH and nothing prints.
5. **Fail loudly, never silently.**
6. **No implicit global toolchain.** The version of a language or a compiler belongs to a repository's `mise.toml`. No global mise tools, no second
   version manager. `mise run test:mise-scope` checks it.
7. **The core utilities are on every machine; experiments belong to their repository.** `mise bootstrap` installs the packages where Homebrew would, without
   Homebrew; a Homebrew that is there sees and manages them. An alias that is missing on a machine is a fault of this repository.
8. **Data flows one way, and every file has one writer.** What is declared here is linked or rendered into the home folder
   (`mise run link:dots`) and never edited there; the only way back is a check. A file that a tool rewrites is that tool's own: it is never a link into this
   repository, and our half stands beside it, as `~/.config/git/config` beside `~/.gitconfig`.
9. **Two kinds of tools**, see below.

### Tool installation kinds

- **A, for people and agents on the whole machine:** the packages above, and the programs of `tools/`, which `bun link` puts on the PATH.
- **B, for the checks of one repository:** a source file of that repository. Its checks work on a fresh clone, so they never need an A tool and never
  name a path in dotfiles.

The commands are the `bin` entries of [`package.json`](package.json). Of kind B are `jj-commit`, `jj-push`, `jj-precommit`, `fmt-staged`, `mise-contract`,
`tex-oracle`, `scope-check`, `gate-diagnostics-check`, `script-check` and `skill-check`; all others are of kind A.

## Setup

`mise bootstrap` clones this repository (and first installs git where there is none), installs the packages, a mise among them, and runs
[`tools/repo/machine-init.ts`](tools/repo/machine-init.ts): links, agents, services, and at the end what `mise run doctor` still reports, each with its fix.

- On Linux it asks for the sudo password once. Without a terminal it does not wait, and prints the commands that need root.
- `mise bootstrap status` only looks. `mise run install:tools` adds the packages that otherwise come when first needed.
- A machine without sudo and an Intel Mac are not supported.
- WSL has more: [`config/wsl/README.md`](config/wsl/README.md).

A rented Linux box starts as root, with one line that creates the user and then does the same:

```bash
curl -fsSL https://raw.githubusercontent.com/fuyutarow/dotfiles/alpha/tools/repo/bootstrap-linux.sh | bash
```

From the Mac, `mise run box:init -- <alias>` does this and sets up repositories on it, and `mise run doctor:remote -- <alias>` checks it. Its `Host` block belongs in
`~/.ssh/config.local`, with `Tag smart-open` so that `o` there opens on the Mac. Then `herdr --remote <alias>`.
