import { cli } from "cleye";
import { entry } from "@dotfiles/shared/src/entry.ts";
import { run } from "@dotfiles/shared/src/program.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import {
  managedDistrosFromConfig,
  type KeepaliveRefused,
  type ManagedDistro,
} from "#root/wsl-keepalive.ts";

// Start the WSL distro on a Windows host, and leave the GUEST actually reachable, from the Mac.
// Consumer: human/agent running `mise run wsl:wake`; output is verdict lines.
//
// WHY THIS EXISTS, and why the obvious answer was wrong. When Windows Update reboots the box
// overnight it stops at the logon screen; logon-triggered recovery cannot help until a user signs
// in. That fact was read as "unattended recovery needs auto-logon", and a long detour followed
// (Sysinternals Autologon, LsaStorePrivateData by
// P/Invoke, AutoLogonSID removal) — none of it logs in a MicrosoftAccount that has Windows Hello.
// Measured 2026-09-12 with Windows parked at the logon screen: `wsl.exe` over ssh STARTS THE
// DISTRO ANYWAY, exit 0. The onlogon limit belongs to Task Scheduler, not to WSL.
//
// TWO ROUTES, TRIED IN ORDER — the 2026-09-17 fix. The host is reached over an ssh ALIAS, and the
// right alias depends on a state this script cannot know in advance:
//   r99-lan (mDNS, LAN)   works at the LOGON SCREEN, where Windows Tailscale — a user-session GUI
//                         client — is down, but sshd (a service) answers on the LAN. FAILS when
//                         the caller is not on the same LAN segment (measured: off-subnet, the
//                         mDNS name did not resolve and `wsl:wake` failed outright).
//   r99 (tailnet)         works from ANYWHERE once the box is logged in or Tailscale runs
//                         unattended. Down at the logon screen with attended Tailscale.
// Neither covers both situations, so this tries r99-lan first, then r99. `--host X` pins one.
//
// THE ANCHOR IS NOT OPTIONAL. A bare `wsl.exe --exec /bin/true` returns, its attachment closes,
// and WSL shuts the distro down ~60s later — measured. WSL counts a Windows-side wsl.exe
// attachment as "in use"; work INSIDE the distro does not (see the WSL lifecycle memory). So
// this launches a detached `tail -f /dev/null` to hold one open.
//
// RUNNING IS NOT REACHABLE — the second 2026-09-17 fix. The distro can be Running while `ssh
// <guest>` still times out, because ssh.service inside WSL did not come up (measured: distro up
// 3h, ss showed nothing on the sshd port, `systemctl start ssh` fixed it). Its tailnet node
// answers regardless of Windows logon once the distro's own tailscaled is up, so the guest is the
// right thing to verify. This ends by probing the guest and, if it is silent, starting sshd
// through the host before re-checking — the distro being Running is a means, a reachable guest is
// the goal.

const HOST_FALLBACK = ["r99-lan", "r99"]; // r99-lan for the logon screen, r99 for everywhere else
const SSH_MS = 60_000; // interop on this host measured 0.85-1.9s; 60s is a bound, not an estimate
const GUEST_MS = 15_000; // a guest `true` is a TCP connect + trivial exec; 15s catches a hang
const SETTLE_MS = 5_000; // let the distro finish booting before the state read

/** Nothing was asked of any host. */
class WakeNotStarted extends TaggedError("WakeNotStarted")<{
  message: string;
}> {}

/** What a host answered over ssh; null when it did not, with the reason on stderr. */
async function ssh(
  host: string,
  command: string,
  timeoutMs = SSH_MS,
): Promise<string | null> {
  const said = await run(["ssh", "-o", "ConnectTimeout=10", host, command], {
    timeoutMs,
  });
  return said.match({
    ok: ({ stdout, stderr }) =>
      `${stdout}${stderr}`.replaceAll("\r", "").trim(),
    err: ({ message }) => {
      process.stderr.write(`${host}: ${message}\n`);
      return null;
    },
  });
}

// The host inventory is machine-local (public repo); an explicit --host pins ONE alias, otherwise
// the fallback list is tried in order. Exported so a test can assert the pin-vs-fallback choice
// without reaching for ssh.
export function hostCandidates(hostFlag: string | undefined): string[] {
  return hostFlag === undefined || hostFlag === "" ? HOST_FALLBACK : [hostFlag];
}

// Return the first host whose probe yields usable output, paired with that output. `probe` is
// injected so the selection logic — try in order, first non-empty wins, all-fail is null — is
// testable without a network. A timed-out or empty probe is "not reachable", never a false win.
export async function firstReachable(
  hosts: string[],
  probe: (host: string) => Promise<string | null>,
): Promise<{ host: string; out: string } | null> {
  for (const host of hosts) {
    const out = await probe(host);
    if (out !== null && out !== "") return { host, out };
  }
  return null;
}

/** What the state read says of a host that answers and lists no distro of the name. */
export const NO_SUCH_DISTRO = "NO_SUCH_DISTRO";

// `-l -v` is the only distro-state read that does not itself attach and thus keep the distro alive.
// No row is no value to call Trim on; only a listing that succeeded says that the distro is not there.
function stateCmd(distro: string): string {
  return `$env:WSL_UTF8=1; $r = @((wsl.exe -l -v | Out-String) -split "\`n" | Select-String "${distro}"); if ($r) { ("$($r[0])" -replace "\\s+"," ").Trim() } elseif ($LASTEXITCODE -eq 0) { "${NO_SUCH_DISTRO}" }`;
}

async function probeState(
  host: string,
  distro: string,
): Promise<string | null> {
  const said = await ssh(host, stateCmd(distro));
  // Only a clean exit whose output names the distro counts as reached: a failed ssh prints its error, and reading that as
  // state kept the tailnet route from being tried (measured off-subnet, 2026-09-17).
  return said === NO_SUCH_DISTRO || said?.includes(distro) === true
    ? said
    : null;
}

async function guestReachable(guest: string): Promise<boolean> {
  return (await ssh(guest, "true", GUEST_MS)) !== null;
}

export async function wakeManagedDistros(
  distros: ManagedDistro[],
  wake: (distro: ManagedDistro) => Promise<string>,
): Promise<string[]> {
  const results: string[] = [];
  for (const distro of distros) {
    if (!distro.wake) {
      results.push(`${distro.alias}: skipped (wake off)`);
      continue;
    }
    results.push(await wake(distro));
  }
  return results;
}

export async function wakeOne(
  managed: ManagedDistro,
  candidates: string[],
  statusOnly: boolean,
  readState: typeof probeState = probeState,
): Promise<string> {
  const { alias, distro } = managed;
  const reached = await firstReachable(candidates, (host) =>
    readState(host, distro),
  );
  if (reached === null) return `${alias}: FAILED — host unreachable`;
  if (reached.out === NO_SUCH_DISTRO)
    return `${alias}: FAILED — ${reached.host} has no distro ${distro}; remove the block of ${alias} from ~/.ssh/config.local`;
  const { host } = reached;
  if (statusOnly)
    return `${alias}: ${(await guestReachable(alias)) ? "reachable" : "unreachable"}`;

  if (!reached.out.includes("Running")) {
    const wakeCmd =
      `Start-Process -FilePath "C:\\Windows\\System32\\wsl.exe" ` +
      `-ArgumentList "-d ${distro} -u root --exec /usr/bin/tail -f /dev/null" -WindowStyle Hidden`;
    if ((await ssh(host, wakeCmd)) === null)
      return `${alias}: FAILED — host wake command failed`;
    await Bun.sleep(SETTLE_MS);
    const after = await probeState(host, distro);
    if (after === null || !after.includes("Running"))
      return `${alias}: FAILED — distro did not reach Running`;
  }

  if (await guestReachable(alias)) return `${alias}: reachable`;
  const started = await ssh(
    host,
    `wsl.exe -d ${distro} -u root --exec /usr/bin/systemctl start ssh`,
  );
  if (started === null) return `${alias}: FAILED — could not start guest sshd`;
  await Bun.sleep(SETTLE_MS);
  return (await guestReachable(alias))
    ? `${alias}: reachable after sshd start`
    : `${alias}: FAILED — guest remains unreachable`;
}

async function main(): Promise<
  Result<number, WakeNotStarted | KeepaliveRefused>
> {
  const parsed = cli({
    name: "wsl-wake.ts",
    strictFlags: true,

    parameters: [],
    help: {
      description:
        "Start every managed WSL distro and leave each guest ssh-reachable. Tries the LAN alias then the tailnet alias.",
    },
    flags: {
      host: {
        type: String,
        default: "",
        description:
          "pin ONE ssh alias for the host; default tries r99-lan then r99",
      },
      status: { type: Boolean, default: false },
    },
  });
  if (parsed._.length > 0) {
    return Result.err(
      new WakeNotStarted({ message: `Unexpected argument '${parsed._[0]}'` }),
    );
  }
  if (Bun.which("ssh") === null) {
    return Result.err(new WakeNotStarted({ message: "ssh must be on PATH" }));
  }
  const distros = await managedDistrosFromConfig();
  if (distros.isErr()) return Result.err(distros.error);
  const candidates = hostCandidates(parsed.flags.host);
  const results = await wakeManagedDistros(distros.value, (managed) =>
    wakeOne(managed, candidates, parsed.flags.status),
  );
  for (const result of results) process.stdout.write(`${result}\n`);
  return Result.ok(
    results.every((result) => !result.includes(": FAILED")) ? 0 : 1,
  );
}

if (import.meta.main) await entry(main);
