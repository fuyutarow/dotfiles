---
name: operating-wsl2-on-windows
description: >-
  Operate WSL2 as a headless compute host on Windows — diagnose why C: fills
  while the guest looks healthy, reclaim host disk by the right lever, and
  recover the box when it wedges on its own resources or lifecycle. Use for C:
  ドライブが満杯 / WSL が Windows の C: を食い潰す / Windows disk exhausted by WSL,
  ext4.vhdx or swap.vhdx growth, sparse vhdx won't shrink, offline compaction /
  wsl --shutdown / Optimize-VHD / diskpart compact, vmmemWSL memory, and the
  measurement traps that make host numbers lie. Also WSL2 lifecycle recovery —
  distro Stopped / idle-terminated / WSL won't start / ssh into WSL times out
  after a reboot / stuck at the logon screen. NOT for setting up or securing the
  ssh/Tailscale access itself:
  this skill operates a box already reachable,
  or one wedged on its own disk or lifecycle. Trigger even on a bare "my C: is
  full and I run WSL", "WSL disk won't shrink", or "WSL box unreachable after
  reboot".
---

# Operating WSL2 as a compute host on Windows

English skill; respond in the user's language (default Japanese). Keep **GUEST**, **HOST**, **sparse
vhdx**, **lever**, **allocated vs logical** as identifiers.

## THE LAW

> WSL2's disk is a **sparse ext4.vhdx whose maximum exceeds C: itself**. So the GUEST can fill the
> Windows drive while looking half-empty, and the HOST's own gauges lie the other way. Three rules
> follow. **Measure both halves, never one. Reclaim by WHERE the bytes physically are, not where
> they look. Read every host number as a distribution, not a reading.** Every rule below is one of
> those three, made checkable. The counterfeit each time is a confident number that was never what
> it seemed. This skill exists because that counterfeit is the default.

## The one model that reorganizes everything — GUEST vs HOST

Two disks, and the guest cannot see the one that runs out.

| | GUEST (inside WSL) | HOST (Windows C:) |
|---|---|---|
| What `df` / Task Manager shows | `/` usage inside the distro | C: free |
| The file underneath | one sparse `ext4.vhdx` | that vhdx + pagefile + Windows + apps |
| The trap | vhdx MAX (often ~1 TB) can exceed C:, so guest at 40% can still fill C: | a full C: wedges the guest with **no guest-side error** |

**Corollary that drives everything:** freeing bytes *inside* the guest does not reliably reach C:.
On a sparse vhdx, deletion plus discard can return host allocation live; offline compaction is
another lever. So diagnosis and reclaim both split on
**which disk** — a guest-only view is the failure mode, not the tool.

## Deny-list — the host numbers that lie (each cost a wrong call; verify, do not trust)

Every row was a confident-wrong reading on a real box. The right column is the fix, greppable.

| Reading | Why it lies | Do instead |
|---|---|---|
| `Get-Item.Length` on a vhdx as "disk used" | sparse file: **logical** high-water, not allocated | `du -B1 -s <vhdx>` for allocated; logical only for the cap |
| `du -sh` walking `AppData\Local` | the `Application Data` **junction loops back to Local** → double/∞ count | stat the vhdx as ONE file; exclude `Packages`/junctions |
| `FreePhysicalMemory` as "free RAM" | Windows drives free≈0 by design (caches) | `AvailableMBytes`; a shortage shows as **hard page reads/s**, not the gauge |
| one `LoadPercentage` / PSI `avg10` sample | instantaneous, swings wildly | mean of ≥3 samples; PSI judge on **avg300**, show avg10 |
| `pgscan` total as "reclaiming now" | cumulative since boot — never decreases | sample it as a **rate**; a nonzero total with zero rate is history |
| `fstrim` "N GiB trimmed" as reclaim | trimmed bytes are not host bytes freed; sparse discard can return space live | judge by **C: free delta**: 2026-10-12 delete + fstrim, 20.1 → 34.7 GiB immediately, 31.9 GiB 30 min later; evidence and attribution limits in `references/reclaim.md` |
| `wsl --manage --set-sparse true` as reclaim | no-op if already sparse; and gated behind `--allow-unsafe` since WSL 2.5.6 (corruption reports) | verify per box with `fsutil sparse queryflag`; measure C: after discard, or compact offline after clearing sparse |

The runnable form of this table is `mise run wsl:audit`. It reads both halves with these fixes
applied: sampled, junction-safe, allocated-by-du. Read it before asserting a cause. Full detail and
the measured anchors: `references/measurement.md`.

## Reclaim — pick the lever by WHERE the bytes are, largest first

There is no single "clean up WSL". Each location has its own lever.

| Bytes live in… | Lever | Reclaims | Frees C: how |
|---|---|---|---|
| guest package caches | `disk-reclaim plan clean`; `disk-reclaim run clean --yes` deletes eligible caches and ends with fstrim | GB–tens | frees guest space now; sparse discard may return space to C: live; measure C: after cleanup and fstrim; otherwise compact |
| the vhdx's sparse gap (logical ≫ used) | `disk-reclaim plan vhdx` (plan only, from WSL) | **the biggest**, ~100GB-class | operator compacts offline after `wsl --shutdown` |
| orphaned `swap.vhdx` (dead distro instances) | in PowerShell: `Remove-Item "$env:TEMP\*\swap.vhdx"` | tens of GB, recurring | directly, live-safe (Windows refuses the one in use) |
| winget cache, temp files, Delivery Optimization, WER/dumps | Windows Storage Sense, or `cleanmgr /sagerun:1` after `/sageset:1` | measure C: before and after | on the Windows desktop |
| Windows Update component store | elevated `Dism /Online /Cleanup-Image /StartComponentCleanup` | unknown until measured | slow; needs elevation |
| Windows restore point / VSS shadow storage | `vssadmin list shadowstorage` and `vssadmin list shadows /for=C:` | allocated storage, not ordinary file-scan totals | ASK only; deletion is irreversible and needs the owner; cap with `vssadmin resize shadowstorage` (may remove snapshots); observed 14.8 GB on 2026-10-12, details in `references/reclaim.md` |
| Recycle Bin / `hiberfil.sys` | `Clear-RecycleBin` / elevated `powercfg /h off` | their size | the owner's decision only; hibernation changes a system setting |
| Windows-side app bloat | winget uninstall + `wsl:winget:dump` | tens of GB | directly |
| an unused distro | `wsl.exe --unregister <name>` | its whole vhdx | directly |
| C: is simply too small | relocate: `wsl --manage <distro> --move <D:\path>` | **the whole vhdx**, durable | moves it off C: entirely |

Memory (vmmemWSL) is a different axis. Its levers — `memory=`, `autoMemoryReclaim`, `swap=0`,
`wsl --shutdown` — are in `references/reclaim.md`.

Attack largest-reachable-first. Host cleanup can run live; the vhdx planner only reports, and
compaction needs an idle box. The full order, the Home-vs-Pro method split, and the winget/prune commands:
`references/reclaim.md`.

## Recover — the box is unreachable, decide which layer is down

`ssh <guest>` failing is usually NOT the network. Locate the layer before touching anything.
Measure C: free FIRST, before any restart: a nearly full host drive explains every row below at once.

| Symptom | Layer that is down | Fix |
|---|---|---|
| host ssh works, `wsl -l -v` shows **Stopped** | distro idle-terminated | `mise run wsl:wake` |
| distro **Running** but `ssh <guest>` times out | ssh.service inside WSL never started | `wsl:wake` (it starts sshd via the host) |
| Running, `systemctl is-system-running` stays `initializing` | boot blocked on one running systemd job | find it with `systemctl list-jobs`, kill it; polling does nothing |
| host itself unreachable, box was rebooted | Windows at the logon screen, Tailscale (a GUI client) down | reach host over the **LAN** alias; `wsl:wake` tries it first |
| LAN alias won't resolve | you are off the box's subnet | tailnet alias; unattended Tailscale removes this whole row |
| C: was full, everything wedged | HOST disk exhaustion, not a WSL bug | reclaim C: first (above), then `wsl:wake` |
| host ssh hangs after connect; the banner reads `Exceeded MaxStartups` | host sshd pre-auth slots full | stop opening parallel ssh; it drains within `LoginGraceTime` |
| host CPU pegged; `wsl:audit` flags spinning `sshd` / `sshd-session` | per-connection sshd orphaned (no child, no socket) | `mise run wsl:reap`, then `-- --execute`; never select by CPU time |
| `wsl -l -v` says Running, ssh times out before the banner, `wsl.exe -e` ends with WSAETIMEDOUT, vmmemWSL stands at the `.wslconfig` limit | guest memory exhausted: it pages, and all distributions share that one VM | `wsl --terminate <distro>` gave no memory back (56.0 GiB before and after); `wsl --shutdown` did, then `mise run wsl:wake`. It stops every distribution and, where /tmp is a tmpfs, loses what is in /tmp: tell the owner first. Prevention: the limit on `user.slice` (`config/wsl/user-slice-memory.conf`); doctor's `wsl-memory-limit` reads the limit in force |

`mise run wsl:wake` encodes this: LAN route then tailnet route, wake if Stopped, then verify the
guest. It starts sshd when the guest is silent — Running is not reachable. Root causes and the
unattended-Tailscale fix: `references/lifecycle.md`.

New distros created with `mise run wsl:distro` are reached through the Windows host's OpenSSH
using WSL localhost forwarding: each alias uses `HostName localhost`, its guest SSH port, and
`ProxyJump r99` or `ProxyJump r99-lan` (the selected Windows host alias). The Windows host has
`localhostForwarding=true` in `wsl/wslconfig.win`. A new distro does not depend on `r99-u24` or
another guest's Tailscale being up; `wsl:distro` provisions it over the Windows host connection
and does not wake another distro.

## MUST-NOT-FIRE

| Ask | Route |
|---|---|
| setting up ssh/Tailscale INTO a WSL box, DefaultShell, remote editors | `securing-remote-access` |
| a Linux-only disk/memory question with no Windows host under it | ordinary debugging; no skill |
| "reclaim my Mac/Linux disk" (no WSL2/Windows) | `disk-reclaim` plans cleanup, `mise run gc` does it |
| securing/hardening/exposing the SSH server | `securing-remote-access` |
| the box is healthy and I'm configuring the standing keepalive/.wslconfig | `securing-remote-access` (Setup 4) |

## Fire / no-fire

Fires on a full C: under WSL, a vhdx that won't shrink, swap.vhdx growth, a Stopped distro, or
vmmemWSL pressure. Does not fire on setting up or hardening the ssh/Tailscale access, or on a Linux
disk with no Windows host. The full set — 9 fire, 7 near-miss no-fire, 2 co-fire — is
`tests/triggers.md`.

## Routing — the one sibling cut

| Sibling | Cut (runtime-answerable) |
|---|---|
| `securing-remote-access` | **Cut:** setting up or securing the way IN — ssh, keys, Tailscale, DefaultShell, `.wslconfig` reachability → there; the box already reachable or WEDGED ON ITS OWN disk/lifecycle → here. **Order:** that skill stands the chain up, then this keeps the host alive. **Keys:** reachability theirs; storage (`swap`, `sparseVhd`, vhdx cap) here. |

## Reference index

| File | Covers | Read when |
|---|---|---|
| `references/measurement.md` | every deny-list row in full, the measured anchors, the `wsl:audit` two-leg design and its thresholds | asserting a cause; a host number looks wrong |
| `references/reclaim.md` | the lever ladder, measured sparse discard, VSS storage, offline compaction, read-only damaged VHDX access, winget bloat and distro prune | freeing C:; choosing a reclaim lever or reading a recovery image |
| `references/lifecycle.md` | idle-terminate, the logon-screen / onlogon trap, wsl:wake's two routes + sshd-ensure, unattended Tailscale | the box is down or keeps going unreachable |
