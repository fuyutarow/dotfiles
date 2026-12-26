#!/bin/bash
# shim: bootstrap
# A fresh Linux box (as root) → the slim dotfiles env for user $DOTFILES_USER (default fuyu). Root-only steps here; the rest is the README's one line.
# Usage: curl -fsSL https://raw.githubusercontent.com/fuyutarow/dotfiles/alpha/tools/repo/bootstrap-linux.sh | bash
set -euo pipefail
U="${DOTFILES_USER:-fuyu}"
sed -i '/^HOME=\/root$/d;/^UV_[A-Z_]*=\/\.uv/d' /etc/environment 2> /dev/null || true # vastai/base-image forces HOME=/root and a root-owned /.uv on every user
# Before the account: a bare image has no sudo package, so /etc/sudoers.d does not exist yet.
apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential procps curl file git zsh sudo > /dev/null
id "$U" > /dev/null 2>&1 || {
  useradd -m -s /bin/bash -G sudo "$U"
  echo "$U ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/$U"
}
[ -f /root/.ssh/authorized_keys ] && install -d -m 700 -o "$U" -g "$U" "/home/$U/.ssh" && install -m 600 -o "$U" -g "$U" /root/.ssh/authorized_keys "/home/$U/.ssh/" # -D would leave ~/.ssh root-owned and link-dots could not write ~/.ssh/config
REPO="${DOTFILES_REPO:-https://github.com/fuyutarow/dotfiles}"                                                                                                       # test:fresh points this at the checkout under test
RENTED=""
if [ "${1:-}" = "--rented" ]; then RENTED="1"; fi
# Root prepares the account and prerequisites; the user then types what the README says, and mise installs a mise of its own.
sudo -Hu "$U" env DOTFILES_RENTED="$RENTED" bash -c 'set -e; cd; curl -fsSL https://mise.run | MISE_INSTALL_PATH=/tmp/mise sh; /tmp/mise bootstrap --yes --from "$1" --from-dir ~/dotfiles' _ "$REPO"
chsh -s "$(command -v zsh)" "$U"
