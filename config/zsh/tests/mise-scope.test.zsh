#!/usr/bin/env zsh
# Regression tests for INV-6 — NO IMPLICIT GLOBAL TOOLCHAIN.
#
# Run: `mise run test:mise-scope` — which bounds this file with `timeout`. That bound is an
# assertion: the last case boots the REAL login+interactive config in a pty, so "never
# finished" must read as FAIL, not as a pass that hung.
#
# THE LAW. A managed tool is reachable where a config DECLARES it, or not at all. mise ships
# two delivery paths and this repo keeps them apart:
#   `mise activate` (config/zsh/zshrc)  → INTERACTIVE shells. Per-directory, declaration-driven.
#   the shim dir    (config/zsh/zshenv) → NON-INTERACTIVE shells only. `ssh host 'cmd'` skips .zshrc,
#                                  so activate never runs there and a declared tool would
#                                  otherwise be unreachable.
#
# THE REGRESSION GUARDED (measured 2026-08-06). zshenv added the shim dir unconditionally, so
# both paths ran at once and every installed version squatted a name on the interactive PATH.
# What leaked was the NAME, not a version — the shim resolves the version at exec time and,
# finding no declaration, refuses. `which npm` answered with a path; `npm -V` died with
# "No version is set for shim: npm". A name that exists and cannot run.
#
# Why zsh and not bun (the house default): the unit under test is a startup file whose whole
# behaviour is a function of shell mode (`-o interactive`) and of inherited PATH. Only zsh can
# be started in those modes, and only `zsh/zpty` can give the last case a real login tty.

emulate -L zsh
setopt no_unset extended_glob
zmodload -F zsh/files b:zf_rm

typeset -g PASS=0 FAIL=0
typeset -g ROOT=${0:A:h:h:h:h}
typeset -g ZSH_BIN=${commands[zsh]:-/bin/zsh}
typeset -g SHIMS="$HOME/.local/share/mise/shims"
[[ -f $ROOT/config/zsh/zshenv ]] || { print -r -- "[FAIL] cannot locate config/zsh/zshenv from $ROOT"; exit 1 }

ok()   { print -r -- "[PASS] $1"; (( PASS++ )); return 0 }
bad()  { print -r -- "[FAIL] $1"; (( FAIL++ )); return 0 }
skip() { print -r -- "[SKIP] $1"; return 0 }

# Source zshenv ALONE (zsh -f reads no startup file of its own) under a chosen shell mode and
# a chosen inherited PATH, and report the PATH it produces. $ZSH_BIN is absolute on purpose:
# the incoming PATH is the input under test and may not contain zsh at all.
env_path() {  # $1 = "" | "-i"   $2 = inherited PATH
  local flags=$1 start=$2
  if [[ -n $flags ]]; then
    PATH=$start $ZSH_BIN -f $flags -c "source ${(q)ROOT}/config/zsh/zshenv; print -r -- \$PATH" 2>/dev/null
  else
    PATH=$start $ZSH_BIN -f -c "source ${(q)ROOT}/config/zsh/zshenv; print -r -- \$PATH" 2>/dev/null
  fi
}
on_path()    { [[ ":$2:" == *":$1:"* ]] }
count_path() { local -a p=(${(s.:.)2}); print -r -- ${#${(M)p:#$1}} }

# Non-comment, non-blank lines of $1 that mention $2 — i.e. a LIVE reference, not a tombstone.
live_refs() {
  local f=$1 needle=$2 line
  [[ -f $f ]] || return 0
  while IFS= read -r line; do
    [[ $line == [[:space:]]#(\#|//)* ]] && continue
    [[ -z ${line//[[:space:]]/} ]] && continue
    [[ $line == *$needle* ]] && print -r -- "${f:t}: $line"
  done < $f
}

# Section 6 is callable alone with a temporary XDG_CONFIG_HOME, without login-shell probes.
# Parse TOML rather than matching text: comments and quoted/dotted keys must retain meaning.
check_global_mise_tools() {
  bun -e '
    import { existsSync, readdirSync } from "node:fs";
    import { join } from "node:path";
    const dir = process.argv[1];
    const declaration = process.argv[2];
    const authored = Bun.TOML.parse(await Bun.file(declaration).text());
    const disabledTools = ["github:fuyutarow/agx", "github:fuyutarow/dx"];
    if (Object.keys(authored.tools ?? {}).length !== 0) {
      process.stdout.write(`[FAIL] ${declaration}: expected zero global tool rows\n`);
      process.exit(1);
    }
    const configuredDisabled = authored.settings?.disable_tools;
    if (!Array.isArray(configuredDisabled) ||
        JSON.stringify([...configuredDisabled].sort()) !== JSON.stringify([...disabledTools].sort())) {
      process.stdout.write(`[FAIL] ${declaration}: expected disable_tools for agx and dx\n`);
      process.exit(1);
    }
    const replacements = authored.settings?.url_replacements ?? {};
    if (Object.keys(replacements).some(key => /fuyutarow\/(agx|dx)\//i.test(key))) {
      process.stdout.write(`[FAIL] ${declaration}: agx/dx URL replacements must be absent\n`);
      process.exit(1);
    }
    const root = join(declaration, "../../..");
    for (const name of ["mise.toml", "mise.lock"]) {
      const config = Bun.TOML.parse(await Bun.file(join(root, name)).text());
      if (disabledTools.some(key => Object.hasOwn(config.tools ?? {}, key))) {
        process.stdout.write(`[FAIL] ${name}: agx and dx must not be pinned in a repository or lock\n`);
        process.exit(1);
      }
    }
    const conf = join(dir, "conf.d");
    const files = [join(dir, "config.toml"),
      ...(existsSync(conf) ? readdirSync(conf).filter(name => name.endsWith(".toml")).sort()
        .map(name => join(conf, name)) : [])];
    let failed = false;
    for (const file of files) {
      if (!existsSync(file)) continue;
      try {
        const config = Bun.TOML.parse(await Bun.file(file).text());
        if (config.tools === undefined) continue;
        if (config.tools === null || typeof config.tools !== "object" || Array.isArray(config.tools))
          throw new Error("[tools] must be a table");
        for (const [key, version] of Object.entries(config.tools)) {
          process.stdout.write(`[FAIL] ${file}: forbidden global tool row ${key} = ${JSON.stringify(version)} (INV-6)\n`);
          failed = true;
        }
      } catch (error) {
        process.stdout.write(`[FAIL] ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
        failed = true;
      }
    }
    if (!failed) process.stdout.write(`[PASS] global mise config: zero tool rows; agx and dx disabled in the authored settings\n`);
    process.exit(failed ? 1 : 0);
  ' "${XDG_CONFIG_HOME:-$HOME/.config}/mise" "$ROOT/config/mise/dotfiles.toml"
}

if [[ ${1:-} == --global-config-only ]]; then
  check_global_mise_tools
  exit $?
fi

typeset -g BASE=/usr/bin:/bin:/usr/sbin:/sbin

# --- 1. the non-interactive contract: the shim dir IS delivered -----------------------------
# This is `ssh host 'cmd'`. It reads only .zshenv, so without the shim dir a DECLARED tool
# would be unreachable over ssh — the one job the shim dir still has.
out=$(env_path "" $BASE)
on_path $SHIMS "$out" && ok "non-interactive: shim dir is on PATH" \
                      || bad "non-interactive: shim dir MISSING — ssh host 'cmd' loses every declared tool"

# --- 2. the interactive contract: the shim dir is WITHHELD ----------------------------------
# The regression itself. Interactive shells get tools from `mise activate` only.
out=$(env_path "-i" $BASE)
on_path $SHIMS "$out" && bad "interactive: shim dir LEAKED onto PATH (INV-6 violated)" \
                      || ok "interactive: shim dir is withheld"

# --- 3. ~/.local/bin is unconditional in both modes ------------------------------------------
# Narrowing the shim dir must not narrow the reason .zshenv exists: standalone CLIs
# (codex, claude, ccc, uv) must stay visible to `ssh host 'cmd'`.
if [[ -d $HOME/.local/bin ]]; then
  out=$(env_path "" $BASE)
  on_path "$HOME/.local/bin" "$out" && ok "non-interactive: ~/.local/bin still delivered" \
                                    || bad "non-interactive: ~/.local/bin lost"
  out=$(env_path "-i" $BASE)
  on_path "$HOME/.local/bin" "$out" && ok "interactive: ~/.local/bin still delivered" \
                                    || bad "interactive: ~/.local/bin lost"
else
  skip "~/.local/bin absent on this machine"
fi

# --- 4. inheritance cannot smuggle the shim dir in -------------------------------------------
# An interactive shell inherits PATH from whatever spawned it: the tmux server, an editor, a
# non-interactive parent that legitimately had the shim dir. Gating the ADD is not enough —
# .zshenv must also STRIP, or the gate is decorative.
out=$(env_path "-i" "$SHIMS:$BASE")
on_path $SHIMS "$out" && bad "interactive: inherited shim dir survived (strip is missing)" \
                      || ok "interactive: inherited shim dir is stripped"

# --- 4b. the SECOND carrier: mise's own stashed base PATH ------------------------------------
# `mise activate` exports __MISE_ORIG_PATH and reuses an inherited one verbatim, rebuilding
# PATH from it on every hook. Stripping $path alone is therefore not enough: mise restores the
# shim dir one prompt later. Caught by case 9 on 2026-08-06, pinned hermetically here.
out=$(__MISE_ORIG_PATH="$SHIMS:$BASE" $ZSH_BIN -f -i \
        -c "source ${(q)ROOT}/config/zsh/zshenv; print -r -- \$__MISE_ORIG_PATH" 2>/dev/null)
on_path $SHIMS "$out" && bad "interactive: shim dir survives in __MISE_ORIG_PATH (mise will restore it)" \
                      || ok "interactive: shim dir stripped from __MISE_ORIG_PATH too"
out=$(__MISE_ORIG_PATH="$SHIMS:$BASE" $ZSH_BIN -f \
        -c "source ${(q)ROOT}/config/zsh/zshenv; print -r -- \$__MISE_ORIG_PATH" 2>/dev/null)
on_path $SHIMS "$out" && ok "non-interactive: __MISE_ORIG_PATH left intact" \
                      || bad "non-interactive: __MISE_ORIG_PATH was stripped — ssh-cmd delivery weakened"

# --- 5. re-entry does not duplicate the entry ------------------------------------------------
# .zshenv is read again by every nested zsh; a strip-then-prepend that failed to strip would
# grow PATH without bound.
out=$(env_path "" "$SHIMS:$BASE")
n=$(count_path $SHIMS "$out")
[[ $n == 1 ]] && ok "non-interactive: shim dir appears exactly once on re-entry" \
              || bad "non-interactive: shim dir appears $n times (strip-then-prepend broken)"

# --- 6. no global tool rows; agx and dx are disabled against stale repository pins ------------
# config.toml and every conf.d/*.toml count; any tool row violates INV-6.
check_global_mise_tools && ok "global mise tool scope obeys INV-6" \
                        || bad "global mise tool scope violates INV-6"
[[ -e $HOME/.tool-versions ]] && bad "~/.tool-versions exists — a global default by another name" \
                              || ok "no ~/.tool-versions"

# --- 7. no second version manager hooks a login shell ----------------------------------------
# fnm was removed 2026-08-06: it held no node (`fnm list` → only `* system`) yet ran `fnm env`
# on every login, prepending a PATH entry no config asked for and leaving 1672 stale dirs in
# ~/.local/state/fnm_multishells. Tombstone COMMENTS are fine; live references are not.
for tool in fnm nvm volta nodenv asdf; do
  refs=""
  for f in $ROOT/config/zsh/zprofile.mac $ROOT/config/zsh/zprofile.wsl $ROOT/config/zsh/zshenv $ROOT/config/zsh/zshrc \
           $ROOT/mise.toml; do
    refs+="$(live_refs $f $tool)"
  done
  [[ -n $refs ]] && bad "live '$tool' reference in shell startup: $refs" \
                 || ok "no live '$tool' reference in shell startup"
done
refs=""
for f in $ROOT/config/zsh/zprofile.mac $ROOT/config/zsh/zprofile.wsl $ROOT/config/zsh/zshenv $ROOT/config/zsh/zshrc; do
  refs+="$(live_refs $f 'use -g')$(live_refs $f 'use --global')"
done
[[ -n $refs ]] && bad "shell startup runs a global mise pin: $refs" \
               || ok "shell startup never runs 'mise use -g'"

# --- 7b. the same law, checked on the OUTCOME rather than on this repo's files ---------------
# The loop above reads the four files this repo tracks. INV-6 is not a statement about those
# files — it is a statement about a LOGIN SHELL — and a version manager can hook one from a file
# the repo has never heard of. That is not hypothetical: ~/.profile, which zsh ignores but
# `sh -l` and `bash -l` read, carried a juliaup block whose FIRST PATH entry was an absolute
# ~/.juliaup/bin, installed out-of-band and contradicting config/zsh/zshrc's recorded decision that
# julia is mise-managed and juliaup deliberately unused. Section 7 could not see it, because it
# was looking at the wrong noun.
#
# So ask the shells themselves. This covers any source — tracked, untracked, or appended by an
# installer tomorrow. sh and bash are included precisely because zsh is NOT the only login shell
# on the box, and they are the two that read ~/.profile.
#
# Machine-state, so a missing shell SKIPs rather than fails; a fresh clone must stay green.
for _sh in zsh sh bash; do
  _bin=$(command -v $_sh 2>/dev/null) || _bin=""
  if [[ -z $_bin ]]; then
    skip "no $_sh on PATH — login-shell PATH not checked for it"
    continue
  fi
  # -l only: an INTERACTIVE probe would need a pty (that is case 9's job) and would hang here.
  _lp=$($_bin -lc 'printf %s "$PATH"' 2>/dev/null)
  _hits=""
  for _vm in juliaup fnm nvm volta nodenv asdf rbenv pyenv; do
    [[ ":$_lp:" == *"/.$_vm/"* || ":$_lp:" == *"/$_vm/"* ]] && _hits+=" $_vm"
  done
  [[ -n $_hits ]] && bad "$_sh -l PATH carries a second version manager:$_hits — INV-6 says a managed tool is reachable where a config DECLARES it, or not at all" \
                  || ok "$_sh -l PATH carries no second version manager"
done
unset _sh _bin _lp _hits _vm

# --- 8. end to end, in the real ssh-cmd environment ------------------------------------------
# [bootstrap.packages] declares bun in every cwd; this is distinct from mise's repo-scoped versions.
if [[ -d $SHIMS && -f $ROOT/mise.toml && -e $SHIMS/bun ]]; then
  out=$(env -i HOME=$HOME TERM=dumb PATH=$BASE $ZSH_BIN -c "source ${(q)ROOT}/config/zsh/zshenv; cd ${(q)ROOT} && bun --version" 2>&1)
  [[ $out == [0-9]*.[0-9]* ]] && ok "ssh-cmd env, declared dir: bun runs ($out)" \
                              || bad "ssh-cmd env, declared dir: bun did not run ($out)"
  out=$(env -i HOME=$HOME TERM=dumb PATH=$BASE $ZSH_BIN -c "source ${(q)ROOT}/config/zsh/zshenv; cd ${(q)HOME} && bun --version" 2>&1)
  [[ $out == [0-9]*.[0-9]* ]] && ok "ssh-cmd env, HOME: declared core bun runs ($out)" \
                              || bad "ssh-cmd env, HOME: core bun unavailable ($out)"
else
  skip "mise shim dir or bun shim absent — end-to-end delivery cases not run"
fi

# --- 8b. the declared version wins over a folder that stands before the shim dir ---------------
# zshenv puts Homebrew and ~/.local/bin before the shim dir, and mise places tool folders where the shim dir stands unless
# `activate_aggressive` is set. Hermetic: a temporary HOME and project, and the global settings of THIS checkout, not the deployed ones.
# The declared bun is a `path:` stub, so nothing is downloaded.
if (( ${+commands[mise]} )); then
  () {
    local tmp=$(mktemp -d)
    tmp=${tmp:A}
    {
      local home=$tmp/home proj=$tmp/project
      mkdir -p $home/.local/bin $home/.local/share/mise/shims $home/.config/mise/conf.d $proj/declared/bin
      cp $ROOT/config/mise/dotfiles.toml $home/.config/mise/conf.d/dotfiles.toml
      print -r -- $'#!/bin/sh\necho shadow' > $home/.local/bin/bun
      print -r -- $'#!/bin/sh\necho declared' > $proj/declared/bin/bun
      chmod +x $home/.local/bin/bun $proj/declared/bin/bun
      print -r -- $'[tools]\nbun = "path:'$proj$'/declared"' > $proj/mise.toml
      local run="source ${(q)ROOT}/config/zsh/zshenv; cd ${(q)proj} && ${(q)commands[mise]} exec -- sh -c 'bun --version'"
      out=$(env -i HOME=$home TERM=dumb PATH=$BASE MISE_OFFLINE=1 MISE_TRUSTED_CONFIG_PATHS=$tmp $ZSH_BIN -f -c $run 2>&1)
      [[ $out == declared ]] && ok "non-interactive mise exec: the declared version wins" \
                             || bad "non-interactive mise exec: declared version shadowed (got: $out)"
    } always {
      zf_rm -rf $tmp
    }
  }
else
  skip "mise absent — declared-version precedence not run"
fi

# --- 9. THE USER-VISIBLE CASE: a real login+interactive shell, in $HOME -----------------------
# Cases 1-8 test zshenv in isolation. This one boots the WHOLE chain — zshenv, zprofile
# (Homebrew, sheldon, direnv), zshrc (mise activate), the final PATH-hygiene pass — in a real
# pty, because any one of those files could re-add the shim dir after zshenv withheld it.
# This is the exact shell the user types in, at the exact directory where nothing is declared.
if zmodload zsh/zpty 2>/dev/null; then
  probe='print -r -- "SHIMS_ON_PATH=$([[ ":$PATH:" == *":$HOME/.local/share/mise/shims:"* ]] && echo YES || echo NO)"'
  out=""
  zpty -d MS 2>/dev/null
  if zpty MS $ZSH_BIN -l -i; then
    zpty -w MS "cd $HOME"
    zpty -w MS $probe
    zpty -w MS 'exit'
    while zpty -r MS chunk; do out+=$chunk; done
    zpty -d MS 2>/dev/null
    case $out in
      *SHIMS_ON_PATH=NO*)  ok  "real login+interactive shell in \$HOME: no shim dir on PATH" ;;
      *SHIMS_ON_PATH=YES*) bad "real login+interactive shell in \$HOME: shim dir LEAKED — some later startup file re-adds it" ;;
      *)                   bad "real login+interactive shell in \$HOME: probe never reported" ;;
    esac
  else
    skip "zpty could not start a login shell"
  fi
else
  skip "zsh/zpty unavailable — real-shell case not run"
fi

print -r -- "---"
print -r -- "passed=$PASS failed=$FAIL"
(( FAIL == 0 ))
