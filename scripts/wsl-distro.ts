import { cli } from "cleye";
import { Result } from "@dotfiles/shared/src/result.ts";
import { fileFailure, type FileUnusable } from "@dotfiles/shared/src/files.ts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Options = {
  name: string;
  /** Required only when the distro is not installed yet; an adopted distro needs no image. */
  image: string | undefined;
  port: number;
  alias: string;
  /** Guest login user. Required unless the distro's /etc/wsl.conf already names [user] default. */
  user: string | undefined;
  host: "r99-lan" | "r99" | undefined;
  dryRun: boolean;
};

/** The Windows host alias a managed block jumps through when --host is not given. */
const DEFAULT_JUMP_HOST = "r99";
const USER_MARKER = "dotfiles-wsl-user:";
/**
 * WSL localhost forwarding binds the IPv4 loopback only, and the Windows jump host resolves
 * `localhost` to ::1 first (connection refused), so managed blocks name 127.0.0.1 literally.
 * Every alias carries its own HostKeyAlias because 127.0.0.1:<port> is a different guest per block.
 */
const LOOPBACK_HOST = "127.0.0.1";

type PlannedCommand = { label: string; argv: string[] };

const PRIMARY = "r99-u24";
export const PRIMARY_DISTRO_RECORD = { alias: PRIMARY, distro: "Ubuntu-24.04" };

function validAlias(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value);
}

function validWslName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value);
}

function validUser(value: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/u.test(value);
}

type BlockSpec = {
  id: string;
  distro: string;
  hostName: string;
  port: number;
  user: string;
  /** Windows host alias to jump through (r99 or r99-lan). */
  proxyJump: string;
  /** A `# WSL-Wake:` directive carried over from the block being replaced. */
  wakeDirective: string | undefined;
};

function markedBlock(spec: BlockSpec): string {
  return [
    `# BEGIN dotfiles-wsl:${spec.id}`,
    `# WSL-Distro: ${spec.distro}`,
    ...(spec.wakeDirective === undefined ? [] : [spec.wakeDirective]),
    `Host ${spec.id} ${spec.id}-code`,
    "    Tag smart-open",
    `    HostName ${spec.hostName}`,
    `    HostKeyAlias ${spec.id}`,
    `    Port ${spec.port}`,
    `    User ${spec.user}`,
    `    ProxyJump ${spec.proxyJump}`,
    `# END dotfiles-wsl:${spec.id}`,
  ].join("\n");
}

type HostBlock = {
  start: number;
  end: number;
  text: string;
  aliases: string[];
};

function hostBlocks(contents: string): HostBlock[] {
  const lines = contents.split("\n");
  const starts = lines.flatMap((line, index) =>
    /^\s*Host\s+/iu.test(line) ? [index] : [],
  );
  return starts.map((start, offset) => {
    const next = starts[offset + 1];
    const nextMatch = lines.findIndex(
      (line, index) => index > start && /^\s*Match\s+/iu.test(line),
    );
    let end = lines.length;
    if (next !== undefined) end = next;
    if (nextMatch !== -1 && nextMatch < end) end = nextMatch;
    while (end > start + 1) {
      const trailing = (lines[end - 1] ?? "").trim();
      if (trailing !== "" && !trailing.startsWith("#")) break;
      end -= 1;
    }
    end += 1;
    const aliases = (lines[start] ?? "").trim().split(/\s+/u).slice(1);
    return { start, end, text: lines.slice(start, end).join("\n"), aliases };
  });
}

function replaceRange(
  contents: string,
  start: number,
  end: number,
  replacement: string,
): string {
  const lines = contents.split("\n");
  const before = lines.slice(0, start).join("\n");
  const after = lines.slice(end).join("\n");
  const result = `${before}${before === "" ? "" : "\n"}${replacement}${after === "" ? "" : `\n${after}`}`;
  return contents.endsWith("\n") && !result.endsWith("\n")
    ? `${result}\n`
    : result;
}

function replaceMarked(
  contents: string,
  id: string,
  replacement: string,
): string | null {
  const lines = contents.split("\n");
  const begin = `# BEGIN dotfiles-wsl:${id}`;
  const end = `# END dotfiles-wsl:${id}`;
  const start = lines.indexOf(begin);
  if (start === -1) return null;
  const stop = lines.indexOf(end, start + 1);
  if (stop === -1) return null;
  return replaceRange(contents, start, stop + 1, replacement);
}

function markedContents(contents: string, id: string): string | undefined {
  const lines = contents.split("\n");
  const markers = lines.map((line) => line.replace(/\r$/u, ""));
  const begin = markers.indexOf(`# BEGIN dotfiles-wsl:${id}`);
  const end = markers.indexOf(`# END dotfiles-wsl:${id}`, begin + 1);
  return begin === -1 || end === -1
    ? undefined
    : lines.slice(begin, end + 1).join("\n");
}

export type ManagedWslBlockNormalization = { id: string; missing: string[] };
export type ManagedWslNormalization = {
  contents: string;
  blocks: ManagedWslBlockNormalization[];
};

/**
 * Rewrite a loopback block's `HostName localhost` to 127.0.0.1 and add the per-alias
 * HostKeyAlias when absent. Blocks with any other HostName (a direct address) and an existing
 * HostKeyAlias are left untouched. Line endings are preserved.
 */
function pinLoopbackBlock(contents: string, id: string, begin: number): string {
  const block = markedContents(contents.slice(begin), id);
  if (block === undefined) return contents;
  const lines = block.split("\n");
  const hostNameAt = lines.findIndex((line) =>
    /^[ \t]*HostName[ \t]+(?:localhost|127\.0\.0\.1)[ \t]*\r?$/iu.test(line),
  );
  if (hostNameAt === -1) return contents;
  const hostName = lines[hostNameAt] ?? "";
  const eol = hostName.endsWith("\r") ? "\r" : "";
  const indent = /^[ \t]*/u.exec(hostName)?.[0] ?? "    ";
  lines[hostNameAt] = `${indent}HostName ${LOOPBACK_HOST}${eol}`;
  if (!lines.some((line) => /^[ \t]*HostKeyAlias[ \t]+\S/iu.test(line))) {
    lines.splice(hostNameAt + 1, 0, `${indent}HostKeyAlias ${id}${eol}`);
  }
  const rewritten = lines.join("\n");
  return `${contents.slice(0, begin)}${rewritten}${contents.slice(begin + block.length)}`;
}

/** Normalize all marked WSL blocks and report which declared pieces were absent. */
export function normalizeManagedWslConfig(
  contents: string,
): ManagedWslNormalization {
  const ids = [
    ...contents.matchAll(
      /^# BEGIN dotfiles-wsl:([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/gmu,
    ),
  ].map((match) => match[1] ?? "");
  let updated = contents;
  const blocks: ManagedWslBlockNormalization[] = [];
  for (const id of ids) {
    const block = markedContents(updated, id);
    if (block === undefined) {
      blocks.push({ id, missing: ["matching END marker"] });
      continue;
    }
    const missing: string[] = [];
    const hasSmartOpen = /^\s*Tag\s+smart-open\s*$/imu.test(block);
    const hostLine = /^([ \t]*Host[ \t]+)([^\r\n]*?)([ \t]*)(\r\n|\n)/mu.exec(
      block,
    );
    if (hostLine === null) {
      blocks.push({ id, missing: ["Host line"] });
      continue;
    }
    const aliases =
      hostLine[2]
        ?.trim()
        .split(/[ \t]+/u)
        .filter(Boolean) ?? [];
    const hasCodeAlias = aliases.includes(`${id}-code`);
    if (!hasCodeAlias) missing.push(`${id}-code alias`);
    if (!hasSmartOpen) missing.push("Tag smart-open");
    const begin = updated.indexOf(`# BEGIN dotfiles-wsl:${id}`);
    const hostStart = begin + hostLine.index;
    const hostEnd = hostStart + hostLine[0].length;
    let hostReplacement = hostLine[0];
    if (!hasCodeAlias) {
      const separator = hostLine[2] === "" ? "" : " ";
      hostReplacement = `${hostLine[1]}${hostLine[2]}${separator}${id}-code${hostLine[3]}${hostLine[4]}`;
    }
    updated = `${updated.slice(0, hostStart)}${hostReplacement}${updated.slice(hostEnd)}`;
    if (!hasSmartOpen) {
      const tagAt = hostStart + hostReplacement.length;
      updated = `${updated.slice(0, tagAt)}    Tag smart-open${hostLine[4]}${updated.slice(tagAt)}`;
    }
    updated = pinLoopbackBlock(updated, id, begin);
    blocks.push({ id, missing });
  }
  return { contents: updated, blocks };
}

function diffLines(contents: string): string[] {
  if (contents === "") return [];
  const lines = contents.split(/\r?\n/u);
  if (contents.endsWith("\n")) lines.pop();
  return lines;
}

/** A compact unified diff for the line-preserving normalizer's output. */
export function unifiedConfigDiff(
  before: string,
  after: string,
  label = "~/.ssh/config.local",
): string {
  if (before === after) return "";
  const oldLines = diffLines(before);
  const newLines = diffLines(after);
  const width = newLines.length + 1;
  const cells = (oldLines.length + 1) * width;
  if (cells > 4_000_000) {
    const oldStart = oldLines.length === 0 ? 0 : 1;
    const newStart = newLines.length === 0 ? 0 : 1;
    return [
      `--- a/${label}`,
      `+++ b/${label}`,
      `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`,
      ...oldLines.map((line) => `-${line}`),
      ...newLines.map((line) => `+${line}`),
      "",
    ].join("\n");
  }
  const lcs = new Uint32Array((oldLines.length + 1) * width);
  for (let oldIndex = oldLines.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newLines.length - 1; newIndex >= 0; newIndex -= 1) {
      const here = oldIndex * width + newIndex;
      lcs[here] =
        oldLines[oldIndex] === newLines[newIndex]
          ? 1 + (lcs[(oldIndex + 1) * width + newIndex + 1] ?? 0)
          : Math.max(
              lcs[(oldIndex + 1) * width + newIndex] ?? 0,
              lcs[oldIndex * width + newIndex + 1] ?? 0,
            );
    }
  }
  const operations: Array<{
    kind: "context" | "delete" | "add";
    line: string;
    oldBefore: number;
    newBefore: number;
  }> = [];
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldLines.length || newIndex < newLines.length) {
    const oldLine = oldLines[oldIndex];
    const newLine = newLines[newIndex];
    if (oldLine !== undefined && oldLine === newLine) {
      operations.push({
        kind: "context",
        line: oldLine,
        oldBefore: oldIndex,
        newBefore: newIndex,
      });
      oldIndex += 1;
      newIndex += 1;
    } else if (
      oldLine !== undefined &&
      (newLine === undefined ||
        (lcs[(oldIndex + 1) * width + newIndex] ?? 0) >=
          (lcs[oldIndex * width + newIndex + 1] ?? 0))
    ) {
      operations.push({
        kind: "delete",
        line: oldLine,
        oldBefore: oldIndex,
        newBefore: newIndex,
      });
      oldIndex += 1;
    } else if (newLine !== undefined) {
      operations.push({
        kind: "add",
        line: newLine,
        oldBefore: oldIndex,
        newBefore: newIndex,
      });
      newIndex += 1;
    }
  }
  const changed = operations.flatMap((operation, index) =>
    operation.kind === "context" ? [] : [index],
  );
  const hunks: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - 3);
    const end = Math.min(operations.length, index + 4);
    const previous = hunks.at(-1);
    if (previous !== undefined && start <= previous[1]) previous[1] = end;
    else hunks.push([start, end]);
  }
  const lines = [`--- a/${label}`, `+++ b/${label}`];
  const prefixes = { context: " ", delete: "-", add: "+" };
  for (const [start, end] of hunks) {
    const hunk = operations.slice(start, end);
    const first = hunk[0];
    if (first === undefined) continue;
    const oldCount = hunk.filter(
      (operation) => operation.kind !== "add",
    ).length;
    const newCount = hunk.filter(
      (operation) => operation.kind !== "delete",
    ).length;
    const oldStart = first.oldBefore + (oldCount === 0 ? 0 : 1);
    const newStart = first.newBefore + (newCount === 0 ? 0 : 1);
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const operation of hunk) {
      lines.push(`${prefixes[operation.kind]}${operation.line}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export type RepairConfigResult = { changed: boolean; diff: string };

export async function repairConfigLocal(
  path: string,
  check = false,
): Promise<RepairConfigResult | Error> {
  const contents = await Bun.file(path)
    .text()
    .catch(
      (error: unknown) => new Error(`could not read ${path}: ${String(error)}`),
    );
  if (contents instanceof Error) return contents;
  const normalized = normalizeManagedWslConfig(contents).contents;
  const diff = unifiedConfigDiff(contents, normalized);
  if (normalized === contents || check)
    return { changed: normalized !== contents, diff };
  const fileInfo = await stat(path).catch(
    (error: unknown) => new Error(`could not stat ${path}: ${String(error)}`),
  );
  if (fileInfo instanceof Error) return fileInfo;
  const timestamp = Temporal.Now.instant().toString({
    fractionalSecondDigits: 3,
  });
  const backupPath = `${path}.bak-${timestamp.replaceAll(/[-:.]/gu, "")}`;
  const backup = await copyFile(path, backupPath, constants.COPYFILE_EXCL)
    .then(() => true)
    .catch(
      (error: unknown) =>
        new Error(`could not create backup ${backupPath}: ${String(error)}`),
    );
  if (backup instanceof Error) return backup;
  const temporary = join(
    dirname(path),
    `.${basename(path)}.tmp-${randomUUID()}`,
  );
  const write = await Bun.write(temporary, normalized)
    .then(() => chmod(temporary, fileInfo.mode & 0o777))
    .then(() => rename(temporary, path))
    .then(() => true)
    .catch(async (error: unknown) => {
      await unlink(temporary).catch(() => null);
      return new Error(
        `could not atomically replace ${path}: ${String(error)}`,
      );
    });
  return write instanceof Error ? write : { changed: true, diff };
}

function replaceHostAliases(
  contents: string,
  aliases: string[],
  replacement: string,
): string {
  const target = hostBlocks(contents).find(
    (block) =>
      aliases.every((alias) => block.aliases.includes(alias)) &&
      block.aliases.every((alias) => aliases.includes(alias)),
  );
  if (target === undefined) {
    const suffix = contents === "" || contents.endsWith("\n") ? "" : "\n";
    return `${contents}${suffix}${replacement}\n`;
  }
  return replaceRange(contents, target.start, target.end, replacement);
}

export type AliasBlockSpec = Omit<BlockSpec, "hostName" | "wakeDirective">;

/**
 * Update only this alias's marked block; unrelated SSH blocks remain byte-for-byte intact.
 * The guest is reached through the Windows host's own SSH/Tailscale node: WSL localhost
 * forwarding (config/wsl/wslconfig.win localhostForwarding=true) exposes the guest sshd port on
 * the Windows host's IPv4 loopback (127.0.0.1), so no in-VM tailscaled is involved.
 */
export function writeAliasBlock(
  contents: string,
  spec: AliasBlockSpec,
): string {
  const existing = markedContents(contents, spec.id);
  const wakeDirective =
    existing === undefined
      ? undefined
      : /^\s*# WSL-Wake:\s*\S+\s*$/imu.exec(existing)?.[0].trim();
  const replacement = markedBlock({
    ...spec,
    hostName: LOOPBACK_HOST,
    wakeDirective,
  });
  const updated = replaceMarked(contents, spec.id, replacement);
  return (
    updated ??
    replaceHostAliases(contents, [spec.id, `${spec.id}-code`], replacement)
  );
}

export async function updateConfigLocal(
  path: string,
  spec: AliasBlockSpec,
): Promise<Result<void, FileUnusable>> {
  const contents = await Result.tryPromise({
    try: () => Bun.file(path).text(),
    catch: fileFailure(path),
  });
  // Writing the block over a file that could not be read would drop the rest of it.
  if (contents.isErr() && contents.error._tag === "FileUnusable")
    return Result.err(contents.error);
  await Bun.write(path, writeAliasBlock(contents.unwrapOr(""), spec));
  return Result.ok(undefined);
}

function psEncoded(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Matches the [user] section header in /etc/wsl.conf (used inside the guest script). */
const GUEST_USER_SECTION = "^[[:space:]]*\\[user\\][[:space:]]*$";

/**
 * Root script run inside the distro. The login user is never chosen by this script when the
 * distro already has one: an existing /etc/wsl.conf [user] default is read and used, the user
 * is created only when absent, and wsl.conf is written only when it has no [user] section.
 * Prints `dotfiles-wsl-user: <user>` last so the caller can write the SSH block.
 */
export function guestSetupScript(
  options: Options,
  publicKeyBase64: string,
): string {
  const { port } = options;
  return `set -eu
requested='${options.user ?? ""}'
existing=
if [ -f /etc/wsl.conf ]; then
  existing=$(sed -n '/${GUEST_USER_SECTION}/,/^[[:space:]]*\\[/{s/^[[:space:]]*default[[:space:]]*=[[:space:]]*\\([^[:space:]]*\\).*$/\\1/p;}' /etc/wsl.conf | head -n 1)
fi
if [ -n "$existing" ]; then
  if [ -n "$requested" ] && [ "$requested" != "$existing" ]; then
    echo "FATAL: /etc/wsl.conf already sets [user] default=$existing; --user $requested would conflict. Omit --user or pass --user $existing." >&2
    exit 1
  fi
  user=$existing
elif [ -n "$requested" ]; then
  user=$requested
else
  echo "FATAL: /etc/wsl.conf has no [user] default; pass --user to name the guest login user." >&2
  exit 1
fi
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server sudo
if ! id "$user" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$user"
  usermod -aG sudo "$user"
fi
if [ ! -f /etc/wsl.conf ]; then
  printf '[boot]\\nsystemd=true\\n\\n[user]\\ndefault=%s\\n' "$user" > /etc/wsl.conf
elif ! grep -Eq '${GUEST_USER_SECTION}' /etc/wsl.conf; then
  printf '\\n[user]\\ndefault=%s\\n' "$user" >> /etc/wsl.conf
fi
install -d -m 755 /etc/ssh/sshd_config.d
printf 'Port ${port}\\nListenAddress 0.0.0.0\\nPubkeyAuthentication yes\\n' > /etc/ssh/sshd_config.d/00-dotfiles-port.conf
home=$(getent passwd "$user" | cut -d: -f6)
group=$(id -gn "$user")
install -d -m 700 -o "$user" -g "$group" "$home/.ssh"
key=$(printf '%s' '${publicKeyBase64}' | base64 -d)
grep -Fqx -- "$key" "$home/.ssh/authorized_keys" 2>/dev/null || printf '%s\\n' "$key" >> "$home/.ssh/authorized_keys"
chown "$user:$group" "$home/.ssh/authorized_keys"
chmod 600 "$home/.ssh/authorized_keys"
/usr/sbin/sshd -t
if [ ! -d /run/systemd/system ]; then
  echo "FATAL: systemd is not running in this distro; set [boot] systemd=true in /etc/wsl.conf and run wsl.exe --terminate" >&2
  exit 1
fi
systemctl enable --now ssh
systemctl is-enabled --quiet ssh
systemctl is-active --quiet ssh
printf '${USER_MARKER} %s\\n' "$user"
`;
}

export function hostProvisionScript(
  options: Options,
  publicKeyBase64: string,
): string {
  const guestScript = guestSetupScript(options, publicKeyBase64);
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Distro = '${options.name}'
$Image = '${options.image ?? ""}'
$User = '${options.user ?? ""}'
$Port = ${options.port}
$Installed = ((wsl.exe --list --quiet 2>&1 | Out-String).Replace([string][char]0, '') -split '\\r?\\n' | ForEach-Object { $_.Trim().TrimStart('*').Trim() })
if ($Installed -notcontains $Distro) {
  if ($Image -eq '') { throw "$Distro is not installed: --image is required to install it" }
  if ($User -eq '') { throw "$Distro is not installed: --user is required to create its login user" }
  $Help = (wsl.exe --help 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { throw 'wsl.exe --help failed' }
  if ($Help -notmatch '--name' -or $Help -notmatch '--no-launch') { throw 'Installed wsl.exe does not support --name and --no-launch' }
  $Online = (wsl.exe --list --online 2>&1 | Out-String).Replace([string][char]0, '')
  if ($LASTEXITCODE -ne 0) { throw 'wsl.exe --list --online failed' }
  if ($Online -notmatch ('(?im)^\\s*' + [regex]::Escape($Image) + '(?:\\s|$)')) { throw "Image not listed online: $Image" }
  if ($Help -match '--distribution') {
    Write-Output 'install form: wsl.exe --install --distribution <image> --name <distro> --no-launch'
    wsl.exe --install --distribution $Image --name $Distro --no-launch
  } else {
    Write-Output 'install form: wsl.exe --install <image> --name <distro> --no-launch'
    wsl.exe --install $Image --name $Distro --no-launch
  }
  if ($LASTEXITCODE -ne 0) { throw 'WSL distro installation failed' }
} else { Write-Output "already installed: $Distro (adopting it: install skipped)" }
$GuestScript = @'
${guestScript.trimEnd()}
'@
& wsl.exe -d $Distro -u root --exec bash -lc $GuestScript
if ($LASTEXITCODE -ne 0) { throw 'guest initialization or sshd verification failed' }
Write-Output "guest sshd is enabled on port $Port"
`;
}

/** Read the login user the guest script reports on its last line. */
export function parseGuestUser(output: string): string | undefined {
  const match = new RegExp(`^${USER_MARKER}\\s*(\\S+)\\s*$`, "mu").exec(
    output.replaceAll("\0", ""),
  );
  const user = match?.[1];
  return user !== undefined && validUser(user) ? user : undefined;
}

/** The Windows host alias used both to provision and as the block's ProxyJump. */
export function jumpHost(options: Options): string {
  return options.host ?? DEFAULT_JUMP_HOST;
}

const configLocalPath = (): string => join(homedir(), ".ssh", "config.local");

/** The block that would be written; the user is a placeholder until the guest reports it. */
export function plannedBlock(options: Options, user?: string): string {
  return markedBlock({
    id: options.alias,
    distro: options.name,
    hostName: LOOPBACK_HOST,
    port: options.port,
    user: user ?? options.user ?? "<guest /etc/wsl.conf [user] default>",
    proxyJump: jumpHost(options),
    wakeDirective: undefined,
  });
}

export function generatePlan(
  options: Options,
  keyBase64 = "<public-key-base64>",
): PlannedCommand[] {
  const provision = hostProvisionScript(options, keyBase64);
  const hostCommand = `pwsh -NoProfile -EncodedCommand ${psEncoded(provision)}`;
  return [
    {
      label:
        "install the distro if absent (adopt it if already installed), then configure sshd, the port drop-in, the login user and its authorized key over the Windows host",
      argv: ["ssh", jumpHost(options), hostCommand],
    },
    {
      label: `write marked ~/.ssh/config.local block for ${options.alias} (HostName ${LOOPBACK_HOST}, HostKeyAlias ${options.alias}, Port ${options.port}, ProxyJump ${jumpHost(options)})`,
      argv: ["write-config-local", configLocalPath()],
    },
    {
      label: `verify ssh ${options.alias} and print OS identity`,
      argv: ["ssh", options.alias, "uname -a; cat /etc/os-release | head -2"],
    },
  ];
}

export function validateOptions(parsed: {
  flags: {
    name: string | undefined;
    image: string | undefined;
    port: number | undefined;
    alias: string | undefined;
    user: string | undefined;
    host: string | undefined;
    dryRun: boolean;
  };
  _: unknown[];
}): Options | Error {
  const name = parsed.flags.name ?? "";
  const image = parsed.flags.image ?? "";
  const port = parsed.flags.port ?? Number.NaN;
  const alias = parsed.flags.alias ?? "";
  const user = parsed.flags.user ?? "";
  const host = parsed.flags.host ?? "";
  const { dryRun } = parsed.flags;
  if (parsed._.length > 0)
    return new Error(`Unexpected argument '${String(parsed._[0])}'`);
  if (name.trim() === "" || alias.trim() === "") {
    return new Error("--name and --alias are required");
  }
  if (!validWslName(name) || (image !== "" && !validWslName(image)))
    return new Error(
      "--name and --image may contain only letters, numbers, dot, underscore, and hyphen",
    );
  if (user !== "" && !validUser(user))
    return new Error(
      "--user must be a Linux login name: lowercase letters, digits, underscore, hyphen; at most 32 characters",
    );
  if (
    !validAlias(alias) ||
    alias === "r99" ||
    alias === "r99-lan" ||
    alias === PRIMARY
  ) {
    return new Error(`invalid or reserved SSH alias '${alias}'`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return new Error("--port must be an integer from 1 through 65535");
  }
  if (host !== "" && host !== "r99-lan" && host !== "r99") {
    return new Error("--host must be r99-lan or r99");
  }
  return {
    name,
    image: image === "" ? undefined : image,
    port,
    alias,
    user: user === "" ? undefined : user,
    host: host === "" ? undefined : host,
    dryRun,
  };
}

type RunResult = { code: number; out: string; timedOut: boolean };

async function runCommand(
  argv: string[],
  timeoutMs: number,
): Promise<RunResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", signal });
  const output = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, code]) => ({ code, out: `${stdout}${stderr}` }));
  const timed = new Promise<null>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve(null);
      },
      { once: true },
    );
  });
  const result = await Promise.race([output, timed]);
  return result === null
    ? { code: -1, out: "", timedOut: true }
    : { ...result, out: result.out.replaceAll("\r", ""), timedOut: false };
}

async function main(): Promise<number | Error> {
  const parsed = cli({
    name: "wsl-distro.ts",
    strictFlags: true,

    parameters: ["[action]"],
    help: {
      description:
        "Create or adopt a named WSL distro and add its SSH alias. The alias reaches the guest by ProxyJump through the Windows host's Tailscale node and WSL localhost forwarding (the block pins HostName 127.0.0.1 with a per-alias HostKeyAlias), so no in-VM tailscaled and no other distro is needed.",
    },
    flags: {
      name: { type: String, description: "WSL distro registration name" },
      image: {
        type: String,
        description:
          "image listed by wsl --list --online (only to install a distro that is absent)",
      },
      port: { type: Number, description: "guest sshd port" },
      alias: {
        type: String,
        description: "SSH alias to add to ~/.ssh/config.local",
      },
      user: {
        type: String,
        description:
          "guest login user; required unless the distro's /etc/wsl.conf already sets [user] default, which is then used",
      },
      host: {
        type: String,
        description:
          "Windows SSH alias to provision through and ProxyJump via: r99 (default) or r99-lan",
      },
      dryRun: {
        type: Boolean,
        default: false,
        description: "print every planned command without running it",
      },
      check: {
        type: Boolean,
        default: false,
        description: "show pending config repairs without writing",
      },
    },
  });
  if (parsed._.length > 0) {
    if (parsed._.length !== 1 || parsed._[0] !== "repair-config")
      return new Error(`Unexpected argument '${String(parsed._[0])}'`);
    const repaired = await repairConfigLocal(
      join(homedir(), ".ssh", "config.local"),
      parsed.flags.check,
    );
    if (repaired instanceof Error) return repaired;
    if (parsed.flags.check && repaired.diff !== "")
      process.stdout.write(repaired.diff);
    if (parsed.flags.check) return repaired.changed ? 1 : 0;
    process.stdout.write(
      repaired.changed
        ? "repaired managed WSL blocks (code aliases, smart-open tags, 127.0.0.1 HostName, HostKeyAlias) in ~/.ssh/config.local\n"
        : "managed WSL config in ~/.ssh/config.local is already normalized\n",
    );
    return 0;
  }
  if (parsed.flags.check)
    return new Error("--check requires the repair-config action");
  const options = validateOptions(parsed);
  if (options instanceof Error) return options;
  const plan = generatePlan(options);
  if (options.dryRun) {
    for (const command of plan) {
      process.stdout.write(`${command.label}: ${command.argv.join(" ")}\n`);
    }
    process.stdout.write(`block to write:\n${plannedBlock(options)}\n`);
    process.stdout.write(
      "Remote PowerShell actions (one encoded host command): wsl.exe --list --quiet; if the distro is absent: wsl.exe --help; wsl.exe --list --online; check image; wsl.exe --install --distribution <image> --name <distro> --no-launch (or positional image form when --distribution is absent), which requires --image and --user; if it is already installed (adopt): skip install. Guest root script: read /etc/wsl.conf [user] default (or use --user); create the user only when absent; write /etc/wsl.conf only when it has no [user] section; install openssh-server; write the port drop-in; add the public key to that user's authorized_keys; systemctl enable --now ssh and verify. No wsl:wake and no r99-u24 dependency.\n",
    );
    return 0;
  }
  const keyPath = join(homedir(), ".ssh", "id_ed25519.pub");
  const read = await Result.tryPromise({
    try: () => Bun.file(keyPath).text(),
    catch: fileFailure(keyPath),
  });
  if (read.isErr() && read.error._tag === "FileUnusable")
    return new Error(read.error.message);
  const publicKey = read.unwrapOr("");
  if (
    !publicKey.trim().startsWith("ssh-") &&
    !publicKey.trim().startsWith("ecdsa-")
  ) {
    return new Error(`missing or invalid public key: ${keyPath}`);
  }
  if (Bun.which("ssh") === null) return new Error("ssh must be on PATH");

  const host = jumpHost(options);
  const provision = hostProvisionScript(
    options,
    Buffer.from(publicKey.trim()).toString("base64"),
  );
  const hostCommand = `pwsh -NoProfile -EncodedCommand ${psEncoded(provision)}`;
  const provisionArgv = ["ssh", "-o", "ConnectTimeout=10", host, hostCommand];
  process.stdout.write(
    `provision: ssh ${host} pwsh -NoProfile -EncodedCommand <powershell-script>\n`,
  );
  const provisioned = await runCommand(provisionArgv, 900_000);
  process.stdout.write(provisioned.out);
  if (provisioned.code !== 0 || provisioned.timedOut)
    return new Error("remote WSL distro provisioning failed");
  const user = parseGuestUser(provisioned.out);
  if (user === undefined)
    return new Error(
      `provisioning did not report the guest login user (${USER_MARKER} <name>)`,
    );

  const updated = await updateConfigLocal(configLocalPath(), {
    id: options.alias,
    distro: options.name,
    port: options.port,
    user,
    proxyJump: host,
  });
  if (updated.isErr()) return new Error(updated.error.message);
  process.stdout.write(
    `updated marked SSH block ${options.alias} in ${configLocalPath()}\n`,
  );

  const verifyArgv = [
    "ssh",
    options.alias,
    "uname -a; cat /etc/os-release | head -2",
  ];
  process.stdout.write(`verify: ${verifyArgv.join(" ")}\n`);
  const verified = await runCommand(verifyArgv, 60_000);
  process.stdout.write(verified.out);
  return verified.code === 0 && !verified.timedOut
    ? 0
    : new Error("final SSH verification failed");
}

if (import.meta.main) {
  const result = await Promise.try(main).then(
    (value) => value,
    (error: unknown) =>
      new Error(error instanceof Error ? error.message : String(error)),
  );
  if (result instanceof Error) {
    process.stderr.write(`FATAL: ${result.message}\n`);
    process.exitCode = 2;
  } else {
    process.exitCode = result;
  }
}
