#!/usr/bin/env zsh
# WSL-specific aliases — sourced from config/zsh/aliases.zsh when $IS_WSL.
# Common aliases live in config/zsh/aliases.zsh; only WSL-only ones belong here.
#
# THIS FILE IS THE HOME OF EVERY WSL↔WINDOWS BRIDGE, on purpose: it is sourced by EVERY
# interactive shell (aliases.zsh → here; zshrc loads sheldon when .zprofile was skipped).
# config/zsh/zprofile.wsl is LOGIN-only. config/herdr/config.toml forces `[terminal] shell_mode = "login"`
# so herdr panes DO read zprofile.wsl too now — but keep anything a pane needs here regardless:
# a bare `zsh`, an SSH session, or shell_mode reverting to non-login would otherwise silently
# skip it. (Historical bug, root-caused 2026-08-23: herdr's PRE-shell_mode=login non-login
# panes had no Homebrew on PATH, so `command -v sheldon` failed in zshrc with no fallback —
# aliases.zsh, and everything sourced from here, silently never loaded. See config/herdr/config.toml.)

# ── WSL identity ──────────────────────────────────────────────────────────────
# Windows-launched sessions get WSL_DISTRO_NAME injected; sshd- and herdr-born ones do NOT.
# Every VS Code-family launcher keys its "am I in WSL?" test on that var, then falls back to a
# WSL1-era `uname -r` regex ("...-Microsoft") that today's "-microsoft-standard-WSL2" kernels
# never match. Missing var ⇒ launcher decides it is NOT in WSL ⇒ it hands Windows a raw
# /mnt/c/... path, which interop rewrites as \\wsl.localhost\<distro>\mnt\c\... — the UNC host
# prompt ("host 'wsl.localhost' was not found in the list of allowed hosts"). Derive it; never
# hardcode. Everything below depends on this being set FIRST.
if [[ -z "$WSL_DISTRO_NAME" ]] && command -v wslpath > /dev/null 2>&1; then
  _wsl_root="$(wslpath -w / 2> /dev/null)"
  _wsl_root="${_wsl_root%\\}"
  [[ "$_wsl_root" == '\\'* ]] && export WSL_DISTRO_NAME="${_wsl_root##*\\}"
  unset _wsl_root
fi
# Belt and braces for the paths we do NOT control (a raw `code`, an extension spawning the CLI):
# tell Windows-side Node that this UNC host is trusted, so the prompt cannot appear at all.
# WSLENV's /w flag is what carries the var across the WSL→Windows boundary.
export NODE_UNC_HOST_ALLOWLIST="wsl.localhost"
case ":$WSLENV:" in
  *":NODE_UNC_HOST_ALLOWLIST/w:"*) ;;
  *) export WSLENV="NODE_UNC_HOST_ALLOWLIST/w:${WSLENV:-}" ;;
esac

# ── Truecolor ─────────────────────────────────────────────────────────────────
# Windows Terminal does not export COLORTERM into WSL (iTerm2 does on macOS), so apps saw only
# TERM=xterm-256color and fell back to 256 colours: Claude Code and herdr looked washed out
# next to the Mac. Verified 2026-11-09: COLORTERM was empty in a Windows Terminal WSL session.
# Windows Terminal renders 24-bit colour, so declaring it is accurate. tmux's own RGB feature
# is in config/tmux/clipboard.conf.
export COLORTERM=truecolor

# ── Windows-exe symlink farm ──────────────────────────────────────────────────
# Curated allowlist, NOT full interop:
#  * Windows-ONLY tools earn a symlink into ~/.local/bin (explorer, powershell, agy, the IDE
#    launchers). The huge parent dirs stay OFF $PATH — TAB-completion over 9p is slow.
#  * Cross-platform development tools (uv/uvx, claude, rg …) retain their Linux install and
#    priority. Codex deliberately splits: Homebrew owns plain `codex`, while the runtime owns
#    explicit `codex.exe`. Never add `codex.exe` here: its facade owns path conversion, Windows
#    CODEX_HOME, and refresh after a Desktop upgrade.
#  * Why symlinks and not PATH: ~/.local/bin is already on the PATH of every long-lived env
#    snapshot (herdr's server freezes its env at start and has no way to refresh it). A new
#    symlink changes directory CONTENT, not PATH — so it lands in ALL live panes instantly.
typeset -gA _WIN_EXES=(
  explorer.exe    '/mnt/c/Windows/explorer.exe'
  powershell.exe  '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
  agy.exe         '/mnt/c/Users/*/AppData/Local/Microsoft/WinGet/Packages/Google.AntigravityCLI_*/agy.exe'
  # Bare name too: `alias agy=agy.exe` only fires in an interactive zsh, but scripts resolve via
  # PATH — agents/skills/driving-antigravity/scripts/probe-models.sh gates on `command -v agy`.
  agy             '/mnt/c/Users/*/AppData/Local/Microsoft/WinGet/Packages/Google.AntigravityCLI_*/agy.exe'
  # NOT .exe files: the sh launchers VS Code / Antigravity ship FOR WSL. They self-locate via
  # `realpath "$0"`, so symlinking them is safe. Never link Code.exe / "Antigravity IDE.exe"
  # directly — that opens a Windows-side window with no remote attachment.
  code            '/mnt/c/Users/*/AppData/Local/Programs/Microsoft VS Code/bin/code'
  antigravity-ide '/mnt/c/Users/*/AppData/Local/Programs/Antigravity IDE/bin/antigravity-ide'
)
link-win-exes() {
  local name pat
  local -a hits
  mkdir -p "$HOME/.local/bin"
  for name pat in "${(@kv)_WIN_EXES}"; do
    # -e follows symlinks: a healthy link = one stat. A DANGLING link fails -e and is relinked
    # here — that self-heal is why a Windows-side reinstall or upgrade cannot rot a shim.
    [[ -e "$HOME/.local/bin/$name" ]] && continue
    hits=(${~pat}(N))
    (($#hits)) && ln -sf "$hits[1]" "$HOME/.local/bin/$name"
  done
  # Sweep shims the allowlist no longer owns AND that no longer resolve (e.g. `agy` when
  # Antigravity moved to a winget package dir). A dangling shim is worse than a missing one:
  # `command -v` fails while the name still looks present to a human.
  for name in "$HOME"/.local/bin/*(N@); do
    [[ -e "$name" ]] && continue                      # resolves → keep
    [[ -n "${_WIN_EXES[${name:t}]:-}" ]] && continue  # allowlisted → relinked above
    # Runtime-owned launchers are not this symlink farm's stale state. In particular, deleting a
    # Codex facade during shell startup races its Windows Desktop upgrade/redeployment.
    [[ ${name:t} == codex ]] && continue
    command rm -f -- "$name"
  done
}
link-win-exes

# ── Clipboard read shims (xclip / wl-paste) ───────────────────────────────────
# config/wsl/bin/wsl-clipboard answers clipboard READS from the Windows clipboard via powershell.exe,
# because a read through WSLg's clipboard bridge stalls while Windows holds an image (Claude Code
# Alt+V hung on "Pasting…", 2026-11-13). Copies and PRIMARY go to the real /usr/bin tools.
# Symlinked into ~/.local/bin (ahead of /usr/bin) for the same reason as the farm above: live
# panes with a frozen PATH pick it up immediately.
link-clipboard-shims() {
  local shim=${DOTFILES:-$HOME/dotfiles}/config/wsl/bin/wsl-clipboard name
  [[ -x $shim ]] || return 0
  for name in xclip wl-paste; do
    [[ $(readlink -- "$HOME/.local/bin/$name") == $shim ]] || ln -sf -- "$shim" "$HOME/.local/bin/$name"
  done
}
link-clipboard-shims

# ── Windows desktop calls run in the owner's desktop session ──────────────────
# Windows desktops and clipboards are per Windows session. A long-lived pane keeps the WSL_INTEROP it
# inherited (config/zsh/zshenv picks the newest socket once); after that socket dies, or if it served session
# 0, a Windows program started through it never reaches the owner's desktop — silently.
# tools/repo/wsl-interop-session.ts names the live socket whose powershell.exe runs in explorer.exe's
# session (cached under $XDG_RUNTIME_DIR). `_wsl_desktop_run CMD ARGS…` runs ONE external command with
# WSL_INTEROP set to it, for that command only: this shell's WSL_INTEROP is never changed. When no
# socket qualifies, CMD still runs with the inherited value and one stderr line says so.
# Users: `start` and the VS Code launchers below (`code`/`ide`, hence `e`/`ee`). `o`/`oo`/`open` are
# smart-open (tools/smart-open/src/desktop-interop.ts), `c`/`pp`/`pwdc` the `smart-copy` command (tools/smart-copy).
_wsl_desktop_run() {
  emulate -L zsh
  local helper=${DOTFILES:-$HOME/dotfiles}/tools/repo/wsl-interop-session.ts out last
  local -i rc
  if (( $+commands[bun] )); then
    out=$(bun "$helper" 2>&1); rc=$?
  else
    out='bun is not installed'; rc=127
  fi
  last=${out##*$'\n'}
  if (( rc == 0 )) && [[ -S $last ]]; then
    WSL_INTEROP=$last command "$@"
    return
  fi
  (( rc == 0 )) && last="the helper printed no socket ($last)"
  print -u2 -r -- "${1:t}: no desktop-session WSL interop socket (${last#wsl-interop-session: }); using the inherited WSL_INTEROP"
  command "$@"
}

# `open` = smart-open (tools/smart-open/src/smart-open.ts): attached over ssh/herdr, a URL goes to the machine you
# sit at and a path to its VS Code (Remote-SSH, back to here); otherwise explorer.exe with a Windows path. `o` / `oo` live in
# config/zsh/aliases.zsh.
alias open='smart-open'
# A vouched smart-open forward lets the Mac build a Remote SSH shadow vault for this directory.
obs() {
  emulate -L zsh
  local -a action
  if [[ ${1:-} == --forget ]]; then
    action=(--forget)
    shift
  fi
  if (( $# > 1 )) || [[ ! -d ${1:-$PWD} ]]; then
    print -u2 -- 'obs: usage: obs [--forget] [directory]'
    return 1
  fi
  smart-open --app obsidian "${action[@]}" -- "${${1:-$PWD}:A}"
}
# winget: run the real thing, then refresh the symlink farm (`link-win-exes`, above) so a
# just-installed allowlisted tool is usable in EVERY live pane immediately — PATH never changes,
# so herdr's frozen server env cannot stale it out.
winget() { winget.exe "$@"; link-win-exes; }
alias agy='agy.exe'   # Antigravity CLI: Windows-only binary (winget Google.AntigravityCLI).

# ── VS Code family: always open as a REMOTE-WSL window ────────────────────────
# `code` (VS Code) and `ide` (Antigravity IDE) both route through here.
#
# WHY NOT just call the launcher: its "am I in WSL, and where is the remote extension?" chain is
# fork-rotted and version-fragile. It shells out to the WINDOWS app to locate the extension by the
# MICROSOFT id — Antigravity ships `google.antigravity-remote-wsl` instead (never matches), and
# VS Code's own probe comes back EMPTY after an auto-update (observed 2026-07-14, right after it
# bumped its commit). On any miss the launcher hands Windows a raw /mnt/c path, which interop
# rewrites to \\wsl.localhost\... — that is the UNC-host prompt, and the window that finally opens
# is a Windows-side folder, not a remote session.
#
# Addressing the resolver DIRECTLY with a remote-authority URI skips that whole chain. Both apps
# register `onResolveRemoteAuthority:wsl`, so the URI alone makes them install/start their WSL-side
# server and attach. Verified from inside a herdr pane: window opens, server starts, no prompt.
_remote_uri_open() {
  emulate -L zsh
  local launcher=$1; shift
  local -a args
  local t

  # A flag anywhere (--wait, -d, --version, --install-extension …) → hand the launcher the call
  # untouched. Only plain path arguments get URI treatment; `git` using `code --wait` still works.
  for t in "$@"; do
    [[ $t == -* ]] && { _wsl_desktop_run "$launcher" "$@"; return }
  done
  # No distro name (should be impossible — derived above) → do not forge a broken URI.
  [[ -n $WSL_DISTRO_NAME ]] || { _wsl_desktop_run "$launcher" "$@"; return }

  (( $# )) || set -- "${$(git rev-parse --show-toplevel 2> /dev/null):-$PWD}"

  for t in "$@"; do
    t=${t:A}                                            # absolute, symlink-resolved
    if [[ -d $t ]]; then
      args+=(--folder-uri "vscode-remote://wsl+${WSL_DISTRO_NAME}${t}")
    else
      args+=(--file-uri "vscode-remote://wsl+${WSL_DISTRO_NAME}${t}")
    fi
  done
  _wsl_desktop_run "$launcher" "${args[@]}"
}
code() { _remote_uri_open code "$@" }             # `e` / `ee` (config/zsh/aliases.zsh) land here
ide() { _remote_uri_open antigravity-ide "$@" }   # Antigravity IDE; its CLI is `agy`
unalias start 2> /dev/null  # it was an alias; a function can carry the desktop-session socket
start() { _wsl_desktop_run /mnt/c/Windows/System32/cmd.exe /c start "$@" }  # abs path, NOT a bare `cmd.exe` PATH shim.
# WHY abs path: a bare `cmd.exe` on PATH makes Zed's remote-SSH probe (`cmd.exe /c ver`) exec the
# real Windows cmd via WSL interop -> Zed misdetects this Linux box as Windows. See zprofile.wsl.
alias mnt-d='sudo mount -t drvfs D: /mnt/d' # mount Windows D: drive

# ── Claude Code: force fullscreen rendering over SSH ───────────────────────────
# Claude Code silently falls back to its classic renderer whenever it detects it is running
# over SSH into a Windows-hosted machine — which every WSL SSH session is, regardless of the
# client's own OS — even though `tui: "fullscreen"` (agents/claude/settings.json) is saved.
# No warning, no persistent indicator. Symptom root-caused 2026-08-29: the prompt input box
# scrolls away with the transcript instead of staying pinned at the bottom, because classic
# mode has no split fixed-input-row/scrollable-transcript layout — that only exists in
# fullscreen. CLAUDE_CODE_NO_FLICKER=1 is the documented override that forces fullscreen back
# on regardless of the SSH-to-Windows check. Unconditional here, not gated on $SSH_CONNECTION:
# fullscreen is the intended default either way, and the var has no documented downside for a
# non-SSH WSL shell.
export CLAUDE_CODE_NO_FLICKER=1

# ── tmux: manual attach by design ─────────────────────────────────────────────
# NO auto-attach on inbound SSH — attach on YOUR timing with `t`/`ta` (aliases in
# config/zsh/aliases.zsh), detach with prefix+d. A durable "auto-attach tmux on inbound
# SSH" block used to live here (so a dropped connection during long compute became
# a reattach, not a lost job). Auto-attach was unwanted — removed 2026-06-23.
# To resurrect it (gating on PTY, $SSH_CONNECTION, $NO_TMUX/~/.no-auto-tmux opt-out,
# wedged-server timeout): `git show 28e93b8 -- config/zsh/wsl.zsh`, or `git revert` it.
