# Reason Network

Reason Network is bootstrapped on Linux x86_64 with `mise run reason-network:install`.
The first install verifies the release archive and binary; subsequent runs preserve any
existing executable on PATH, including upstream updates. `mise run reason-network:check`
checks that the executable on PATH runs. On any other platform `install` says that there is
no build and does nothing, with exit 0. Upstream auto-update remains enabled by default.
