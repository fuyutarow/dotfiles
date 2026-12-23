# smart-copy's part of the shell, sourced by config/zsh/aliases.zsh. Keep it quiet: it runs at every shell start.
#
# Clipboard function: stdin to the `smart-copy` command (tools/smart-copy), which feeds the terminal
# (OSC 52) and this machine's native clipboard and decides nothing. `--echo` also writes the text to
# the terminal, like tee, so `c`, `pp` and `q` still show what they copied. smart-copy is a
# root package.json bin, linked by `bun link` (mise run deps); no route logic lives in this shell.
copytoclipboard() {
  if ! command -v smart-copy > /dev/null 2>&1; then
    echo "smart-copy is not on PATH; run mise run deps in the dotfiles checkout" >&2
    return 127
  fi
  smart-copy --echo
}

# Clipboard aliases
alias c='copytoclipboard'
alias pwdc='pwd | copytoclipboard'
