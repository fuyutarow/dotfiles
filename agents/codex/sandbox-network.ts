// The declaration is repo-owned; ~/.codex/config.toml remains Codex-owned. Read with Bun's real
// TOML parser, then edit only the declared top-level assignments to preserve every other byte.
import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

const RecordSchema = z.record(z.string(), z.unknown());
const ApprovalPolicySchema = z.enum(["on-request", "never"]);
const ApprovalsReviewerSchema = z.enum(["user", "auto_review"]);
// Accepted native item names observed in codex-cli 0.162.1.
const StatusLineItemSchema = z.enum([
  "project-name",
  "current-dir",
  "run-state",
  "thread-name",
  "thread-title",
  "git-branch",
  "context-remaining",
  "context-used",
  "five-hour-limit",
  "weekly-limit",
  "codex-version",
  "used-tokens",
  "total-input-tokens",
  "total-output-tokens",
  "thread-credits",
  "estimated-thread-cost",
  "thread-id",
  "fast-mode",
  "model-with-reasoning",
  "reasoning",
  "task-progress",
]);

/** Our declaration, or Codex's own config.toml, is not what this can read; the message names the file. */
export class CodexConfigRefused extends TaggedError("CodexConfigRefused")<{
  message: string;
}> {}

const refuse = (message: string) =>
  Result.err(new CodexConfigRefused({ message }));

function topLevelValues(declared: Declared) {
  return {
    model_context_window: declared.modelContextWindow,
    model_auto_compact_token_limit: declared.modelAutoCompactTokenLimit,
    approval_policy: declared.approvalPolicy,
    approvals_reviewer: declared.approvalsReviewer,
  };
}
const MANAGED_MCP_COMMENT = "# codex-dotfiles-mcp-managed:";
const McpNameSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/u);
const McpEntrySchema = z.object({
  type: z.string().optional(),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
const McpDeclarationSchema = z.object({
  mcpServers: z.record(McpNameSchema, McpEntrySchema),
});

// Codex-only table keys (not in .mcp.json, which Claude Code also reads). They come from the
// `[mcp_servers.<name>]` overlay in config.declared.toml and are rendered after `env`.
export type McpExtras = {
  toolTimeoutSec?: number;
  defaultToolsApprovalMode?: string;
};
export type McpServer = (
  | { type: "http"; url: string }
  | {
      type: "stdio";
      command: string;
      args: string[];
      env: Record<string, string>;
    }
) &
  McpExtras;

export type Declared = {
  networkAccess: boolean;
  modelContextWindow: number;
  modelAutoCompactTokenLimit: number;
  approvalPolicy: z.output<typeof ApprovalPolicySchema>;
  approvalsReviewer: z.output<typeof ApprovalsReviewerSchema>;
  tuiStatusLine: string[];
  tuiFullscreenTranscript: boolean;
  mcpServers: Record<string, McpServer>;
};
export type Live = {
  contents: string | null;
  networkAccess: boolean | null;
  modelContextWindow: number | null;
  modelAutoCompactTokenLimit: number | null;
  approvalPolicy: string | null;
  approvalsReviewer: string | null;
  tuiStatusLine: string[] | null;
  tuiFullscreenTranscript: boolean | null;
  mcpServers: Record<string, McpServer>;
  managedMcpNames: string[];
};

function values(
  root: Record<string, unknown>,
): Result<Omit<Declared, "mcpServers">, CodexConfigRefused> {
  const table = RecordSchema.safeParse(root["sandbox_workspace_write"]);
  const network = z
    .boolean()
    .safeParse(table.success ? table.data["network_access"] : undefined);
  const context = z.number().int().safeParse(root["model_context_window"]);
  const compact = z
    .number()
    .int()
    .safeParse(root["model_auto_compact_token_limit"]);
  const approval = ApprovalPolicySchema.safeParse(root["approval_policy"]);
  const reviewer = ApprovalsReviewerSchema.safeParse(
    root["approvals_reviewer"],
  );
  const tui = RecordSchema.safeParse(root["tui"]);
  const statusLine = z
    .array(StatusLineItemSchema)
    .safeParse(tui.success ? tui.data["status_line"] : undefined);
  const fullscreenTranscript = z
    .boolean()
    .safeParse(tui.success ? tui.data["fullscreen_transcript"] : undefined);
  if (!statusLine.success || !fullscreenTranscript.success)
    return refuse(
      `Codex declaration requires tui.status_line to be an array of native Codex 0.162.1 items and tui.fullscreen_transcript to be boolean: ${StatusLineItemSchema.options.join(", ")}`,
    );
  if (
    network.success &&
    context.success &&
    compact.success &&
    approval.success &&
    reviewer.success
  ) {
    return Result.ok({
      networkAccess: network.data,
      modelContextWindow: context.data,
      modelAutoCompactTokenLimit: compact.data,
      approvalPolicy: approval.data,
      approvalsReviewer: reviewer.data,
      tuiStatusLine: statusLine.data,
      tuiFullscreenTranscript: fullscreenTranscript.data,
    });
  }
  return refuse(
    "Codex declaration requires network_access boolean, integer model limits, approval_policy (on-request|never), approvals_reviewer (user|auto_review), and tui.status_line string array",
  );
}

async function declaredMcpServers(
  dotfiles: string,
): Promise<Result<Record<string, McpServer>, CodexConfigRefused>> {
  const path = join(dotfiles, ".mcp.json");
  const text = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  if (text.isErr()) return refuse(`${path}: ${text.error.message}`);
  const parsed = jsonOf(McpDeclarationSchema).safeParse(text.value);
  if (!parsed.success)
    return refuse(`${path}: invalid MCP declaration: ${parsed.error.message}`);
  const servers: Record<string, McpServer> = {};
  for (const [name, entry] of Object.entries(parsed.data.mcpServers)) {
    if (entry.type === "http" && entry.url !== undefined) {
      servers[name] = { type: "http", url: entry.url };
      continue;
    }
    if (entry.type === "stdio" && entry.command !== undefined) {
      servers[name] = {
        type: "stdio",
        command: entry.command,
        args: entry.args ?? [],
        env: entry.env ?? {},
      };
      continue;
    }
    return refuse(
      `${path}: ${name} must be http with url or stdio with command`,
    );
  }
  return Result.ok(servers);
}

const HOME_TOKEN = "${HOME}";
const McpOverlaySchema = z.strictObject({
  env: z.record(z.string(), z.string()).optional(),
  tool_timeout_sec: z.number().int().positive().optional(),
  default_tools_approval_mode: z.enum(["auto", "prompt", "approve"]).optional(),
});

/** Layer the Codex-only `[mcp_servers.<name>]` overlay of config.declared.toml onto the servers
 * declared in .mcp.json. An overlay may only name a declared server; `env` is stdio-only, and
 * `${HOME}` in its values is the machine's home (never a tracked absolute path). */
function applyMcpOverlay(
  servers: Record<string, McpServer>,
  overlay: unknown,
  home: string,
): Result<Record<string, McpServer>, CodexConfigRefused> {
  if (overlay === undefined) return Result.ok(servers);
  const table = RecordSchema.safeParse(overlay);
  if (!table.success) return refuse("mcp_servers must be a table");
  const merged = { ...servers };
  for (const [name, raw] of Object.entries(table.data)) {
    const server = merged[name];
    if (server === undefined)
      return refuse(`mcp_servers.${name} is not declared in .mcp.json`);
    const parsed = McpOverlaySchema.safeParse(raw);
    if (!parsed.success)
      return refuse(
        `mcp_servers.${name}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
      );
    const { env, tool_timeout_sec, default_tools_approval_mode } = parsed.data;
    if (env !== undefined && server.type !== "stdio")
      return refuse(`mcp_servers.${name}.env needs a stdio server`);
    const withEnv =
      env === undefined || server.type !== "stdio"
        ? server
        : {
            ...server,
            env: {
              ...server.env,
              ...Object.fromEntries(
                Object.entries(env).map(([key, value]) => [
                  key,
                  value.replaceAll(HOME_TOKEN, home),
                ]),
              ),
            },
          };
    merged[name] = {
      ...withEnv,
      ...(tool_timeout_sec === undefined
        ? {}
        : { toolTimeoutSec: tool_timeout_sec }),
      ...(default_tools_approval_mode === undefined
        ? {}
        : { defaultToolsApprovalMode: default_tools_approval_mode }),
    };
  }
  return Result.ok(merged);
}

/** The root table of a TOML text. */
const toml = (
  path: string,
  text: string,
): Result<Record<string, unknown>, CodexConfigRefused> =>
  Result.try({
    try: (): unknown => Bun.TOML.parse(text),
    catch: (cause) =>
      new CodexConfigRefused({
        message: `${path}: not TOML: ${errorMessage(cause)}`,
      }),
  }).andThen((table) => {
    const root = RecordSchema.safeParse(table);
    return root.success ? Result.ok(root.data) : refuse(`${path}: not TOML`);
  });

export async function readDeclared(
  dotfiles: string,
  home: string = process.env["HOME"] ?? homedir(),
): Promise<Result<Declared, CodexConfigRefused>> {
  const path = join(dotfiles, "agents/codex/config.declared.toml");
  const inFile = ({ message }: Error) =>
    new CodexConfigRefused({ message: `${path}: ${message}` });
  const parsed = (
    await Result.tryPromise({
      try: () => readFile(path, "utf8"),
      catch: fileFailure(path),
    })
  )
    .mapError(inFile)
    .andThen((text) => toml(path, text));
  if (parsed.isErr()) return Result.err(parsed.error);
  const own = values(parsed.value).mapError(inFile);
  if (own.isErr()) return Result.err(own.error);
  const servers = await declaredMcpServers(dotfiles);
  if (servers.isErr()) return Result.err(servers.error);
  const mcp = applyMcpOverlay(
    servers.value,
    parsed.value["mcp_servers"],
    home,
  ).mapError(inFile);
  if (mcp.isErr()) return Result.err(mcp.error);
  return Result.ok({ ...own.value, mcpServers: mcp.value });
}

function liveMcpServer(value: unknown): McpServer | undefined {
  const entry = RecordSchema.safeParse(value);
  if (!entry.success) return undefined;
  const timeout = z.number().safeParse(entry.data["tool_timeout_sec"]);
  const approval = z
    .string()
    .safeParse(entry.data["default_tools_approval_mode"]);
  const extras: McpExtras = {
    ...(timeout.success ? { toolTimeoutSec: timeout.data } : {}),
    ...(approval.success ? { defaultToolsApprovalMode: approval.data } : {}),
  };
  const url = z.string().safeParse(entry.data["url"]);
  if (url.success) return { type: "http", url: url.data, ...extras };
  const command = z.string().safeParse(entry.data["command"]);
  if (!command.success) return undefined;
  const args = z.array(z.string()).safeParse(entry.data["args"]);
  const env = z.record(z.string(), z.string()).safeParse(entry.data["env"]);
  return {
    type: "stdio",
    command: command.data,
    args: args.success ? args.data : [],
    env: env.success ? env.data : {},
    ...extras,
  };
}

function managedMcpNames(contents: string | null): string[] {
  const line = contents
    ?.split("\n")
    .find((candidate) => candidate.startsWith(MANAGED_MCP_COMMENT));
  return line === undefined
    ? []
    : line
        .slice(MANAGED_MCP_COMMENT.length)
        .trim()
        .split(",")
        .map((name) => name.trim())
        .filter((name) => McpNameSchema.safeParse(name).success)
        .toSorted();
}

export async function readLive(
  home: string,
): Promise<Result<Live, CodexConfigRefused>> {
  const path = join(home, ".codex/config.toml");
  const read = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  if (read.isErr()) {
    if (read.error._tag === "FileUnusable")
      return refuse(`${path}: ${read.error.message}`);
    return Result.ok({
      contents: null,
      networkAccess: null,
      modelContextWindow: null,
      modelAutoCompactTokenLimit: null,
      approvalPolicy: null,
      approvalsReviewer: null,
      tuiStatusLine: null,
      tuiFullscreenTranscript: null,
      mcpServers: {},
      managedMcpNames: [],
    });
  }
  const parsed = toml(path, read.value);
  if (parsed.isErr()) return Result.err(parsed.error);
  const root = parsed.value;
  const table = RecordSchema.safeParse(root["sandbox_workspace_write"]);
  const network = z
    .boolean()
    .safeParse(table.success ? table.data["network_access"] : undefined);
  const context = z.number().int().safeParse(root["model_context_window"]);
  const compact = z
    .number()
    .int()
    .safeParse(root["model_auto_compact_token_limit"]);
  const approval = z.string().safeParse(root["approval_policy"]);
  const reviewer = z.string().safeParse(root["approvals_reviewer"]);
  const mcpTable = RecordSchema.safeParse(root["mcp_servers"]);
  const mcpServers = Object.fromEntries(
    Object.entries(mcpTable.success ? mcpTable.data : {}).flatMap(
      ([name, value]) => {
        const server = liveMcpServer(value);
        return server === undefined ? [] : [[name, server] as const];
      },
    ),
  );
  const tui = RecordSchema.safeParse(root["tui"]);
  const statusLine = z
    .array(z.string())
    .safeParse(tui.success ? tui.data["status_line"] : undefined);
  const fullscreenTranscript = z
    .boolean()
    .safeParse(tui.success ? tui.data["fullscreen_transcript"] : undefined);
  return Result.ok({
    contents: read.value,
    networkAccess: network.success ? network.data : null,
    modelContextWindow: context.success ? context.data : null,
    modelAutoCompactTokenLimit: compact.success ? compact.data : null,
    approvalPolicy: approval.success ? approval.data : null,
    approvalsReviewer: reviewer.success ? reviewer.data : null,
    tuiStatusLine: statusLine.success ? statusLine.data : null,
    tuiFullscreenTranscript: fullscreenTranscript.success
      ? fullscreenTranscript.data
      : null,
    mcpServers,
    managedMcpNames: managedMcpNames(read.value),
  });
}

export function drift(declared: Declared, live: Live): string[] {
  const lines = [
    live.approvalPolicy === declared.approvalPolicy
      ? null
      : `approval_policy=${String(live.approvalPolicy)}, declared ${declared.approvalPolicy}`,
    live.approvalsReviewer === declared.approvalsReviewer
      ? null
      : `approvals_reviewer=${String(live.approvalsReviewer)}, declared ${declared.approvalsReviewer}`,
    live.networkAccess === declared.networkAccess
      ? null
      : `sandbox_workspace_write.network_access=${String(live.networkAccess)}, declared ${declared.networkAccess}`,
    live.modelContextWindow === declared.modelContextWindow
      ? null
      : `model_context_window=${String(live.modelContextWindow)}, declared ${declared.modelContextWindow}`,
    live.modelAutoCompactTokenLimit === declared.modelAutoCompactTokenLimit
      ? null
      : `model_auto_compact_token_limit=${String(live.modelAutoCompactTokenLimit)}, declared ${declared.modelAutoCompactTokenLimit}`,
    JSON.stringify(live.tuiStatusLine) ===
    JSON.stringify(declared.tuiStatusLine)
      ? null
      : `tui.status_line=${JSON.stringify(live.tuiStatusLine)}, declared ${JSON.stringify(declared.tuiStatusLine)}`,
    live.tuiFullscreenTranscript === declared.tuiFullscreenTranscript
      ? null
      : `tui.fullscreen_transcript=${String(live.tuiFullscreenTranscript)}, declared ${declared.tuiFullscreenTranscript}`,
  ];
  const managed = new Set(live.managedMcpNames);
  const mcpLines = Object.entries(declared.mcpServers).flatMap(
    ([name, server]) =>
      Bun.deepEquals(live.mcpServers[name], server)
        ? []
        : [`mcp_servers.${name} differs from .mcp.json`],
  );
  const stale = live.managedMcpNames
    .filter(
      (name) =>
        !Object.hasOwn(declared.mcpServers, name) &&
        Object.hasOwn(live.mcpServers, name),
    )
    .map((name) => `mcp_servers.${name} is no longer declared`);
  const unmanagedDeclared = Object.keys(declared.mcpServers)
    .filter(
      (name) => !Object.hasOwn(live.mcpServers, name) && !managed.has(name),
    )
    .map((name) => `mcp_servers.${name} missing from ~/.codex/config.toml`);
  return [
    ...lines.flatMap((line) => (line === null ? [] : [line])),
    ...mcpLines,
    ...stale,
    ...unmanagedDeclared,
  ];
}

function replaceScalar(
  line: string,
  key: string,
  value: number | string,
): string | null {
  const assignment = new RegExp(
    `^(\\s*${key}\\s*=\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*'|[+-]?[\\d_]+)(\\s*(?:#.*)?)$`,
    "u",
  ).exec(line);
  return assignment === null
    ? null
    : `${assignment[1]}${JSON.stringify(value)}${assignment[2]}`;
}

function replaceBoolean(line: string, value: boolean): string | null {
  const assignment =
    /^(\s*network_access\s*=\s*)(true|false)(\s*(?:#.*)?)$/u.exec(line);
  return assignment === null
    ? null
    : `${assignment[1]}${value}${assignment[3]}`;
}

function updateTopLevelLine(
  line: string,
  declared: Declared,
): { line: string; key: string } | null {
  for (const [key, value] of Object.entries(topLevelValues(declared))) {
    const changed = replaceScalar(line, key, value);
    if (changed !== null) return { line: changed, key };
  }
  return null;
}

function updateNetworkTable(
  lines: string[],
  start: number,
  limit: number,
  declared: boolean,
): boolean {
  let present = false;
  for (let index = start; index < limit; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const changed = replaceBoolean(line, declared);
    if (changed === null) continue;
    present = true;
    lines[index] = changed;
  }
  return present;
}

function mcpTableName(line: string): string | undefined {
  const match = /^\s*\[mcp_servers\.([a-zA-Z0-9_-]+)\]\s*(?:#.*)?$/u.exec(line);
  return match?.[1];
}

function renderMcpExtras(server: McpExtras): string[] {
  return [
    ...(server.toolTimeoutSec === undefined
      ? []
      : [`tool_timeout_sec = ${server.toolTimeoutSec}`]),
    ...(server.defaultToolsApprovalMode === undefined
      ? []
      : [
          `default_tools_approval_mode = ${JSON.stringify(server.defaultToolsApprovalMode)}`,
        ]),
  ];
}

function renderMcpServer(name: string, server: McpServer): string[] {
  if (server.type === "http")
    return [
      `[mcp_servers.${name}]`,
      `url = ${JSON.stringify(server.url)}`,
      ...renderMcpExtras(server),
    ];
  const env = Object.entries(server.env)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`)
    .join(", ");
  return [
    `[mcp_servers.${name}]`,
    `command = ${JSON.stringify(server.command)}`,
    `args = [${server.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    ...(env === "" ? [] : [`env = { ${env} }`]),
    ...renderMcpExtras(server),
  ];
}

function updateMcpServers(lines: string[], declared: Declared): string[] {
  const owned = new Set([
    ...managedMcpNames(lines.join("\n")),
    ...Object.keys(declared.mcpServers),
  ]);
  const kept = lines.filter((line) => !line.startsWith(MANAGED_MCP_COMMENT));
  const output: string[] = [];
  for (let index = 0; index < kept.length;) {
    const line = kept[index];
    if (line === undefined) break;
    const name = mcpTableName(line);
    if (name === undefined || !owned.has(name)) {
      output.push(line);
      index += 1;
      continue;
    }
    index += 1;
    let nextLine = kept[index];
    while (nextLine !== undefined && !/^\s*\[[^\]]+\]/u.test(nextLine)) {
      index += 1;
      nextLine = kept[index];
    }
  }
  const servers = Object.entries(declared.mcpServers).toSorted(
    ([left], [right]) => left.localeCompare(right),
  );
  if (servers.length === 0) return output;
  while (output.length > 0 && output.at(-1) === "") output.pop();
  if (output.length > 0) output.push("");
  output.push(
    `${MANAGED_MCP_COMMENT} ${servers.map(([name]) => name).join(", ")}`,
    "",
  );
  for (const [index, [name, server]] of servers.entries()) {
    output.push(...renderMcpServer(name, server));
    if (index < servers.length - 1) output.push("");
  }
  return output;
}

function appendTable(lines: string[], block: string[]): void {
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  if (lines.length > 0 && lines.at(-1) !== "") lines.push("");
  lines.push(...block);
}

/** Replace only managed keys inside [tui]; other tui keys and comments stay untouched. */
function updateTuiSettings(lines: string[], declared: Declared): void {
  const statusLine = declared.tuiStatusLine;
  const value = `status_line = [${statusLine.map((item) => JSON.stringify(item)).join(", ")}]`;
  const fullscreen = `fullscreen_transcript = ${declared.tuiFullscreenTranscript}`;
  const start = lines.findIndex((line) =>
    /^\s*\[tui\]\s*(?:#.*)?$/u.test(line),
  );
  if (start < 0) {
    appendTable(lines, ["[tui]", fullscreen, value]);
    return;
  }
  const next = lines.findIndex(
    (line, index) => index > start && /^\s*\[[^\]]+\]/u.test(line),
  );
  const limit = next < 0 ? lines.length : next;
  // An empty table commonly ends in a blank separator; insert before that separator.
  let insertionLimit = limit;
  while (insertionLimit > start + 1 && lines[insertionLimit - 1]?.trim() === "")
    insertionLimit -= 1;
  let key = lines.findIndex(
    (line, index) =>
      index > start && index < limit && /^\s*status_line\s*=/u.test(line),
  );
  let fullscreenKey = lines.findIndex(
    (line, index) =>
      index > start &&
      index < limit &&
      /^\s*fullscreen_transcript\s*=/u.test(line),
  );
  if (fullscreenKey >= 0) lines[fullscreenKey] = fullscreen;
  else {
    const insertion = key >= 0 ? key : insertionLimit;
    lines.splice(insertion, 0, fullscreen);
    if (key >= 0) key += 1;
    fullscreenKey = insertion;
  }
  if (key >= 0) {
    // A multi-line array runs until the line closing its bracket; replace all of it.
    let end = key;
    let line = lines[end];
    while (
      end < lines.length - 1 &&
      line !== undefined &&
      !/\]\s*(?:#.*)?$/u.test(line)
    ) {
      end += 1;
      line = lines[end];
    }
    lines.splice(key, end - key + 1, value);
    return;
  }
  // No status_line existed. Put it after fullscreen_transcript (or preserve trailing layout).
  if (fullscreenKey >= 0) {
    lines.splice(fullscreenKey + 1, 0, value);
    return;
  }
  let last = limit - 1;
  while (last > start && lines[last]?.trim() === "") last -= 1;
  lines.splice(last + 1, 0, value);
}

/** Edit top-level keys textually; a same-named key inside any table is never considered. */
export function edit(contents: string | null, declared: Declared): string {
  const source = contents ?? "";
  const lines = source.split("\n");
  let firstTable = lines.findIndex((line) => /^\s*\[[^\]]+\]/u.test(line));
  if (firstTable < 0) firstTable = lines.length;
  const found = new Set<string>();
  for (let index = 0; index < firstTable; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const changed = updateTopLevelLine(line, declared);
    if (changed === null) continue;
    found.add(changed.key);
    lines[index] = changed.line;
  }
  const prefix = Object.entries(topLevelValues(declared))
    .filter(([key]) => !found.has(key))
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
  if (prefix.length > 0) {
    const insertion = firstTable;
    if (insertion === 0) lines.splice(insertion, 0, ...prefix, "");
    else if (insertion === 1 && lines[0] === "" && source.length === 0)
      lines.splice(0, 1, ...prefix);
    else {
      const before = lines[insertion - 1] ?? "";
      lines.splice(
        insertion,
        0,
        ...(before === "" ? [...prefix, ""] : ["", ...prefix, ""]),
      );
    }
  }
  const existingTable = lines.findIndex((line) =>
    /^\s*\[sandbox_workspace_write\]\s*(?:#.*)?$/u.test(line),
  );
  if (existingTable >= 0) {
    const end = lines.findIndex(
      (line, index) => index > existingTable && /^\s*\[[^\]]+\]/u.test(line),
    );
    const limit = end < 0 ? lines.length : end;
    const present = updateNetworkTable(
      lines,
      existingTable + 1,
      limit,
      declared.networkAccess,
    );
    if (!present)
      lines.splice(limit, 0, `network_access = ${declared.networkAccess}`);
  } else {
    appendTable(lines, [
      "[sandbox_workspace_write]",
      `network_access = ${declared.networkAccess}`,
    ]);
  }
  updateTuiSettings(lines, declared);
  const result = updateMcpServers(lines, declared).join("\n");
  // Keep the file's trailing newline; an appended table must not drop it.
  const trailing = source.length === 0 || source.endsWith("\n");
  return trailing && !result.endsWith("\n") ? `${result}\n` : result;
}
