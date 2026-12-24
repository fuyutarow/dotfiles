# disk-reclaim

Frees disk space without anyone typing it: two timers start it, and the storage hook names it when a drive is short.

| target | what it removes | freed in 28 days (2026-11-26 to 12-24) |
|---|---|---|
| `rip-expire` | entries of the rip graveyard older than 24 hours; above 10 GiB the oldest first, never within the 10 minutes in which a person may take one back | 2,050 GiB |
| `tmpfs` | the user's own folders under a tmpfs that nobody has open and nothing has changed for an hour | 56 GiB |
| `clean` | caches of package managers, through their own clean commands, and those declared in `reclaim.toml` | 12 GiB |
| `builds` | build output that its project makes again | 1.8 GiB |
| `vhdx` | nothing: it plans the offline compaction of the WSL disk and prints the steps | |

```text
disk-reclaim                                  what could go, for a person
disk-reclaim plan [target...]                 the same, one JSON object per candidate
disk-reclaim run <target>... --yes            act; --tier blind stands for the first four targets
disk-reclaim run rip-expire --only <folder> --yes
disk-reclaim free <size>                      take that much from the graveyard now, oldest first
disk-reclaim targets | receipts [--last N]
```

Finished workspaces are collected by `agx ws gc` every night (`scripts/ws-gc-log.ts`), not here.

## What it never does

- It removes nothing it could not look at. An unreadable folder, process, burial record or protected path keeps the candidate, with the reason.
- It checks every candidate again under one lock immediately before it acts: same device and inode, nobody has it open, not a store of jj or git, not a
  listed jj workspace, not below a protected path of `reclaim.toml`, not through a symlink, not across a file system.
- It does not take XDG Trash, a Rust `target` folder or another user's files.
- From an agx worker it refuses to act on the owner's files.

## Outcomes

Exit 0: all selected actions ended. 1: one failed. 2: wrong use, another plan holds the lock, or a drive cannot be measured. 130 and 143: stopped by a signal, after
the receipt of what was done was written. On WSL a run ends with `fstrim` and reports the change of free space on C: beside that of the guest. Every run
leaves a line in `~/.local/state/reclaim/log.jsonl`: judge a target by what it freed there.
