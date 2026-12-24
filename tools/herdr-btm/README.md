# btmp

For dotfiles maintainers: `btm` in interactive zsh is an alias for `btmp`.
Outside a herdr pane, btmp execs the executable returned by `Bun.which("btm")`,
preserving arguments and exit status. Inside a pane it runs that same binary
and reports the `btm` agent and CPU/RAM/tmpfs metadata. The alias cannot recurse:
executable lookup does not consult zsh aliases.

## Automatic presence

`config/herdr/config.toml` adds a **new server-side command timer**, immediately at
startup and every 60 seconds, calling `"$HOME/.bun/bin/btmp" ensure`. Successful
ensure emits no output, so it adds no visible tab-bar status text.
Herdr documents immediate execution, periodic execution, non-overlap, and socket
context in [UI and sidebar](https://herdr.dev/docs/configuration/#ui-and-sidebar).
This works on a headless server; no shell prompt or attached TUI is required.

Ensure requires an explicit `HERDR_SOCKET_PATH`. It locks per socket, reads
`herdr agent list`, and counts rows whose `agent` is exactly `btm`. If one exists,
it checks that agent's tab label and repairs it to `btm` with the documented
`herdr tab rename <TAB_ID> <LABEL>...` command (installed `herdr tab rename --help`).
Tabs already labelled `btm` need no rename; existing panes and processes remain.
The sidebar's configured `tab` token displays this label.
If no btm exists, it creates one tab in the first workspace, or a workspace if
the server is empty. Workspace tokens record creation for the whole server;
ensure copies the token to existing and newly observed workspaces. A closed btm
tab or killed btm stays closed while a workspace carrying the token remains.
Herdr discards the record when all token-bearing workspaces close or the server
restarts; ensure can then create one btm again.

**After a server restart** herdr restores every saved btm tab, but only the
active tab's `btmp` resumes (typed into its shell, about 1.3 s after start);
the other restored tabs stay idle shells, and none has registered an agent when
the startup ensure runs. Ensure therefore counts a tab as btm when its label, a
pane label or an agent says so, and classifies it with `herdr pane process-info`:
live (btm/btmp runs), idle (a lone shell), other (user content) or unknown (pane
not spawned yet; ensure waits for the next tick). It keeps one tab (registered,
then running, then idle; an idle one is relaunched with the argv launch after a
1.5 s recheck unless the record says btm was closed), and closes only the other
tabs that hold a single pane that is live btm or an idle shell. Tabs with
several panes or another program are never closed.
It launches using the documented
[layout.apply argv launch](https://herdr.dev/docs/socket-api/), which returns
the actual tab ID to wait for.
That avoids typing into a shell during startup. Existing workspace focus stays
unchanged. It never closes an existing user pane or removes duplicate user apps.

With installed herdr, bun, btm and the linked btmp bin, normal startup converges
within **20 seconds**. A crashed ensure's lock expires after
30 seconds; allow 60 seconds for that recovery. Repeated and concurrent ensures
are serialized. Manually starting additional btmp instances is not deduplicated.

After landing, install the checkout's bins with the existing `mise run deps`
deployment step and reload the deployed config with `herdr server reload-config`.
No separate OS timer or service is needed. New interactive shells load the alias.

## Verification

`bun test tools/herdr-btm` starts an isolated real herdr server with its socket,
config and home under `/tmp`. It checks startup, respecting pane closure, multiple
workspaces, repeated/concurrent ensure, zsh alias resolution, argument forwarding,
registration and exit status. It does not address the owner's live server.
The patch changeset leaves version selection to release tooling, which writes the
package version and changelog.
