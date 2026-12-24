import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import type { HostKind } from "#src/profiles.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";

export type ApprovedHost = {
  alias: string;
  kind: HostKind;
  transfers: readonly ("fnox" | "codex" | "claude" | "gh")[];
};

/** The alias cannot be used as a deployment target. */
export class HostNotApproved extends TaggedError("HostNotApproved")<{
  message: string;
}> {}

const hostKindSchema = z.enum(["linux", "wsl", "mac"]);

export async function readApprovedHost(
  alias: string,
  file = join(homedir(), ".config/coredev/hosts.toml"),
): Promise<Result<ApprovedHost, HostNotApproved>> {
  const read = await Result.tryPromise({
    try: () => readFile(file, "utf8"),
    catch: fileFailure(file),
  });
  if (read.isErr())
    return Result.err(
      new HostNotApproved({
        message: `approved host '${alias}' unavailable: host registry is missing or unreadable`,
      }),
    );
  const source = read.value;
  const section = `[hosts.${alias}]`;
  const lines = source.split(/\r?\n/u);
  const start = lines.indexOf(section);
  if (start < 0)
    return Result.err(
      new HostNotApproved({ message: `host is not approved: ${alias}` }),
    );
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*\[[^\]]+\]\s*$/u.test(line)) break;
    body.push(line.replace(/#.*$/u, "").trim());
  }
  const values = new Map<string, string>();
  for (const line of body) {
    if (line.length === 0) continue;
    const match = /^(kind|transfers)\s*=\s*(.+)$/u.exec(line);
    if (match === null)
      return Result.err(
        new HostNotApproved({
          message: `invalid host registry entry: ${alias}`,
        }),
      );
    const key = match[1];
    const value = match[2];
    if (key === undefined || value === undefined)
      return Result.err(
        new HostNotApproved({
          message: `invalid host registry entry: ${alias}`,
        }),
      );
    if (values.has(key))
      return Result.err(
        new HostNotApproved({
          message: `duplicate host registry field '${key}' for ${alias}`,
        }),
      );
    values.set(key, value);
  }
  const kindInput = values.get("kind")?.replaceAll(/^"|"$/gu, "");
  const kindValue = hostKindSchema.safeParse(kindInput);
  if (!kindValue.success)
    return Result.err(
      new HostNotApproved({
        message: `invalid target kind for approved host '${alias}'`,
      }),
    );
  const transfersText = values.get("transfers");
  if (transfersText === undefined || !/^\[.*\]$/u.test(transfersText))
    return Result.err(
      new HostNotApproved({
        message: `invalid transfers for approved host '${alias}'`,
      }),
    );
  const transferTokens = [...transfersText.matchAll(/"([a-z-]+)"/gu)].map(
    (match) => match[1],
  );
  const stringTokens = z.array(z.string()).safeParse(transferTokens);
  const residue = transfersText
    .replaceAll(/"[a-z-]+"/gu, "")
    .replaceAll(/[,[\]\s]/gu, "");
  const oldTransfer = transferTokens.includes("codex-auth");
  if (oldTransfer)
    return Result.err(
      new HostNotApproved({
        message:
          "invalid transfer 'codex-auth'; replace it with 'codex', 'claude' and/or 'gh'",
      }),
    );
  const transferSchema = z.array(z.enum(["fnox", "codex", "claude", "gh"]));
  const parsedTransfers = stringTokens.success
    ? transferSchema.safeParse(stringTokens.data)
    : stringTokens;
  if (residue.length > 0 || !parsedTransfers.success)
    return Result.err(
      new HostNotApproved({
        message: `invalid transfers for approved host '${alias}'`,
      }),
    );
  return Result.ok({
    alias,
    kind: kindValue.data,
    transfers: parsedTransfers.data,
  });
}
