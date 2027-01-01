# zshenv drops pane variables inherited by iTerm2, and leaves a real herdr pane alone.
herdr_env_probe() {  # $1 = TERM_PROGRAM  $2 = HERDR_ENV
  env -i HOME="$HOME" PATH=/usr/bin:/bin TZ=UTC TERM_PROGRAM="$1" HERDR_ENV="$2" HERDR_PANE_ID=w1:p1 \
    HERDR_SOCKET_PATH=/nonexistent zsh -f -c \
    'source "$1"; print -r -- "${HERDR_ENV-unset} ${HERDR_PANE_ID-unset} ${HERDR_SOCKET_PATH-unset}"' \
    _ "$ROOT/config/zsh/zshenv" 2>&1
}
[[ $(herdr_env_probe iTerm.app 1) == 'unset unset unset' ]] \
  && ok "iTerm2 shell drops inherited herdr pane variables" \
  || bad "iTerm2 shell drops inherited herdr pane variables"
[[ $(herdr_env_probe herdr 1) == '1 w1:p1 /nonexistent' ]] \
  && ok "herdr pane keeps its variables" || bad "herdr pane keeps its variables"
[[ $(herdr_env_probe iTerm.app 0) == '0 w1:p1 /nonexistent' ]] \
  && ok "HERDR_ENV other than 1 is left alone" || bad "HERDR_ENV other than 1 is left alone"
