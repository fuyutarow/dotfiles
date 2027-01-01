# ccc on our machines

How to use ccc is in the skill its makers keep (`cocoindex-io/cocoindex-code`, declared in `config/mise/dotfiles.toml`) and in `rr --help`. This page has only what
is true of our machines.

- **`ccc` on PATH is a bin of this repository** (`ccc-entry.ts`). `ccc search` is answered by `rr about`, `ccc index` by `rr index`, and `ccc daemon restart`
  by systemd. The engine itself is uv's script, `~/.local/share/uv/tools/cocoindex-code/bin/ccc`; uv writes its command links into a folder off PATH.
- **Agents type `rr`.** Where their skill says `ccc search` or `ccc index`, our search hook refuses the command and names the `rr` command to use instead.
- **One daemon, owned by systemd** (`ccc-daemon.service.wsl`, WSL only). A client that starts its own makes a second one without limits, and nobody can connect
  any more (2026-11-10). `COCOINDEX_CODE_DAEMON_SUPERVISED=1` in `config/zsh/zshenv` keeps clients from it.
- **On the GPU only**, inside a fixed share of its memory (`tools/agent-resource-run/resource-policy.toml`); experiments get the rest.
- **The model** is in `global_settings.yml`, with the reasons for each change: it must find Japanese notes and code by the same question.
- **Indexes** are below `~/.local/share/cocoindex-code/db`, not in the repositories, so that no backup or file walk reads them.

## Changing the model

1. Compare the candidate with the present one on questions whose answers you know, in a folder and a `COCOINDEX_CODE_DIR` of its own.
2. Change it in `global_settings.yml` and restart the daemon.
3. `rr index` in every registered repository (`rr roots` lists those that are loaded; each has `.cocoindex_code/settings.yml`). With another number of dimensions, stop the
   daemon and run `ccc reset` there first.
4. Until a repository is done, its answers by meaning are worthless, also when they look right: the question is embedded by the new model, the text by the old.
