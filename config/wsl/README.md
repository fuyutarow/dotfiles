# WSL

What a WSL distribution has beyond [the setup of every machine](../../README.md#setup).

On WSL, `mise.toml` declares the Homebrew `codex` cask. Install the Windows Codex Desktop
app too, then run `mise run install:ai-clis` from the WSL checkout to deploy explicit `codex.exe`.
The task keeps Claude native to WSL, retains the two distinct config homes, and retires only its
old managed plain-Codex facade. macOS and ordinary Linux retain the standalone Codex installer.
`mise run doctor` verifies both WSL providers and launchers.

WSL itself keeps the time, for every distribution together. Whoever else corrects the clock makes it run wrong: `config/wsl/clock.conf` says who and how.

`/tmp` is on the disk (`tmp.mount` is masked) and systemd-tmpfiles removes what is older than 10 days; all login users together are limited to 85% of the memory without swap (`user-slice-memory.conf`). What `wsl.exe` starts is in the cgroup `/non-systemd`, outside `user.slice`, so the limit does not hold it; what starts through ssh or herdr is inside it.

`/etc/wsl.conf` belongs to each distro (hostname, default user) and is not managed here. WSL
automounts Windows drives at `/mnt` by default. Google Drive's virtual `G:` is not found by WSL automount. Run `mise run wsl:drive-mount`
once to install the declared drvfs entry from `config/wsl/gdrive.fstab` into `/etc/fstab`; WSL will mount
it at `/mnt/g` on later distro starts. `mise run doctor` reports when
that mount is absent. If `G:` goes away on the Windows side, the drvfs mount stays behind and
`stat /mnt/g` fails with ENODEV; `link:dots` and `doctor` then print
`sudo umount -l /mnt/g && mise run wsl:drive-mount && sudo mount /mnt/g` (the lazy unmount detaches
the stale mount; `wsl:drive-mount` treats an existing mount point as prepared). `mise run link:dots` declares `~/Google Drive` for the drive root and
discovers the `Personal-Drive` directory under `My Drive` for `~/Personal-Drive`. The discovered
target is cached in an untracked host-specific file under `~/.local/state/dotfiles/`; an existing
valid link seeds the cache on already-deployed hosts. A fresh discovery walks at most six levels
and 15 seconds, printing its bounds before it starts. The Drive account's folder name is never
stored in this repository.
