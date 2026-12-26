# Agent assets

Repository project policy is maintained in [`../AGENTS.md`](../AGENTS.md) for Claude and
Codex. Global vendor guidance under `claude/` is a separate deployment surface.
`mise run agents:link` links commands and personal Codex guidance; skill installation is
owned by `mise run skills:sync`.

`skills/` contains in-house Agent Skills. `mise run skills:sync` installs bare-name copies into
`~/.claude/skills` and `~/.agents/skills`. The skills of other makers
are declared in [`config/mise/dotfiles.toml`](../config/mise/dotfiles.toml), and mise links them beside the copies.

`operating-the-harness` was retired on 2026-10-21. Its historical manual is in
[`../archives/skills/operating-the-harness/`](../archives/skills/operating-the-harness/); it is a
non-callable reference. Repository-local Claude/Codex configuration remains governed by its
declared source and executable checks under `tools/repo/harness/`.

The Sui integration corrections retained from the former vendor-local note are in
[`sui-vendor-integration-notes.md`](sui-vendor-integration-notes.md).
