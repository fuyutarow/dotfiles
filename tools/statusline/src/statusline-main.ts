// Stdin JSON -> the existing statusline bytes; no harness configuration cutover.
import { peek } from "@dotfiles/shared/src/peek.ts";
import { DIM, ESC, RST } from "#src/ansi.ts";
import { readInput } from "#src/stdin.ts";
import { scanShells } from "#src/shells.ts";
import { presentation } from "#src/presentation.ts";
import { readCoreRuns } from "#src/core-runs.ts";
import cliPackage from "#root/package.json" with { type: "json" };
const { version } = cliPackage;
import { realpath } from "node:fs/promises";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import { cli as cleyeCli } from "cleye";
import { jsonText, z } from "#src/zod.ts";
import {
  SessionStatusSchema,
  type SessionStatus,
} from "#src/session-status.ts";
import { promptParts } from "#src/prompt-stamp.ts";
import { coloredHead, render } from "#src/format.ts";
import { statuslineColumns, wrapThroughSys } from "#src/wrap.ts";
import { buildDataframe } from "#src/build-dataframe.ts";
import { writeStatuslineFleetSession } from "#src/fleet-session.ts";
import { writeUsageSnapshotAsync } from "#src/usage-snapshot.ts";
import { leave } from "@dotfiles/shared/src/leave.ts";
import { readRenderSessions, readOwnerState } from "#src/owner-state.ts";
import { statusForSession } from "#src/session-discovery.ts";

/** A selector flag combination the Codex reader cannot honour; the message names the cause. */
class CodexSelectorFailed extends TaggedError("CodexSelectorFailed")<{
  message: string;
}> {}

async function renderDiscovered(
  cwd: string,
  sessionId?: string,
): Promise<string> {
  const prepared = await presentation(cwd, sessionId);
  if (prepared !== undefined) return prepared;
  const ownerSnapshot = readOwnerState();
  const sessions = (await readRenderSessions(cwd, ownerSnapshot)).filter(
    (session) => sessionId === undefined || session.session_id === sessionId,
  );
  if (sessions.length === 0) {
    const frame = await buildDataframe(
      { cwd },
      {
        ownerSnapshot,
        sources: { codexRate: () => Promise.resolve(Result.ok(undefined)) },
      },
    );
    frame.routes = Result.ok(await readCoreRuns(process.env, null, cwd, []));
    const output = `${render(frame, { layout: "location" })}\n${DIM}no agent session in ${cwd}${RST}\n${render(frame, { layout: "shared" })}`;
    const columns = statuslineColumns();
    return columns === undefined ? output : wrapThroughSys(output, columns);
  }
  const blocks: string[] = [];
  let sharedFrame;
  for (const discovered of sessions) {
    const saved = (await ownerSnapshot)?.fields[
      `session:${discovered.session_id}`
    ];
    const parsed = SessionStatusSchema.safeParse(saved?.value);
    const data =
      parsed.success &&
      parsed.data.sessionId === discovered.session_id &&
      parsed.data.cwd === discovered.cwd &&
      parsed.data.vendor === discovered.vendor &&
      parsed.data.transcriptPath === discovered.transcript_path
        ? parsed.data
        : await statusForSession(discovered, true);
    const codex = discovered.vendor === "codex";
    const frame = await buildDataframe(data, {
      ownerSnapshot,
      codex,
      sources: codex
        ? { agentName: () => Promise.resolve(Result.ok(undefined)) }
        : {},
    });
    if (sharedFrame === undefined)
      blocks.push(render(frame, { layout: "location" }));
    // Prefer the Claude frame for the shared rate row (it includes all providers).
    if (sharedFrame === undefined || !codex) sharedFrame = frame;
    blocks.push(
      render(frame, { codex, layout: "session", source: "transcript" }),
    );
  }
  if (sharedFrame !== undefined && sessionId === undefined)
    sharedFrame.routes = Result.ok(
      await readCoreRuns(
        process.env,
        null,
        cwd,
        sessions.map((session) => session.session_id),
      ),
    );
  if (sharedFrame !== undefined)
    blocks.push(
      render(sharedFrame, {
        codex: sessionId !== undefined && sessions[0]?.vendor === "codex",
        layout: "shared",
      }),
    );
  const output = blocks.join("\n");
  const columns = statuslineColumns();
  return columns === undefined ? output : wrapThroughSys(output, columns);
}
async function renderSelected(sessionId: string): Promise<number> {
  const ownerSnapshot = readOwnerState();
  const sessions = await readRenderSessions(process.cwd(), ownerSnapshot);
  const selected = sessions.find(
    (candidate) => candidate.session_id === sessionId,
  );
  if (selected === undefined) {
    process.stderr.write(
      `FATAL: no live agent session found for ${sessionId}\n`,
    );
    return 1;
  }
  const saved = SessionStatusSchema.safeParse(
    (await ownerSnapshot)?.fields[`session:${selected.session_id}`]?.value,
  );
  const frame = await buildDataframe(
    saved.success &&
      saved.data.sessionId === selected.session_id &&
      saved.data.cwd === selected.cwd &&
      saved.data.vendor === selected.vendor &&
      saved.data.transcriptPath === selected.transcript_path
      ? saved.data
      : await statusForSession(selected, true),
    {
      ownerSnapshot,
      codex: selected.vendor === "codex",
    },
  );
  process.stdout.write(
    render(frame, {
      codex: selected.vendor === "codex",
      layout: "block",
      source: "transcript",
    }),
  );
  return 0;
}
async function cwdForPid(pid: string): Promise<string | null> {
  const procCwd = await peek(realpath(`/proc/${pid}/cwd`), null);
  if (procCwd !== null) return procCwd;
  return null;
}
async function codexSession(cwd?: string, pid?: string, threadId?: string) {
  const { readCodexThreadStatus } =
    await import("#src/adapters/codex-rollout.ts");
  if (pid !== undefined && cwd !== undefined)
    return { session: null, error: "use only one of --pid or --cwd" };
  if (threadId !== undefined && (pid !== undefined || cwd !== undefined))
    return {
      session: null,
      error: "use only one of --thread, --pid or --cwd",
    };
  if (pid !== undefined && !/^[1-9]\d*$/u.test(pid))
    return { session: null, error: "--pid must be a positive process ID" };
  if (threadId !== undefined) {
    const session = await readCodexThreadStatus(threadId);
    return session === undefined
      ? {
          session: null,
          error: `no interactive Codex session found for thread ${threadId}`,
        }
      : { session, cwd: session.cwd, error: null };
  }
  const envPwd = process.env["PWD"];
  const currentCwd =
    envPwd === undefined || envPwd === "" ? process.cwd() : envPwd;
  const selectedCwd =
    cwd ?? (pid === undefined ? currentCwd : await cwdForPid(pid));
  if (selectedCwd === null || selectedCwd === "")
    return { session: null, error: "--codex requires --pid or --cwd" };
  const runtimeId = process.env["CODEX_SESSION_ID"]?.trim();
  if (runtimeId === undefined || runtimeId === "")
    return {
      session: null,
      error:
        "missing Codex runtime identity; supply --thread ID or CODEX_SESSION_ID (cwd/PID alone cannot select a session)",
    };
  const session = await readCodexThreadStatus(runtimeId);
  if (session === undefined || session.cwd !== selectedCwd)
    return {
      session: null,
      error: `no Codex session ${runtimeId} for ${selectedCwd}`,
    };
  return { session, cwd: selectedCwd, error: null };
}
const CodexSelectorFlagsSchema = z.object({
  cwd: z.string().optional(),
  pid: z.string().optional(),
  thread: z.string().optional(),
});
async function codexSessionFromFlags(
  flags: unknown,
): Promise<Result<SessionStatus, CodexSelectorFailed>> {
  const parsedFlags = CodexSelectorFlagsSchema.safeParse(flags);
  if (!parsedFlags.success) {
    const field = parsedFlags.error.issues[0]?.path.map(String).join(".");
    return Result.err(
      new CodexSelectorFailed({
        message: `invalid Codex selector${field === undefined ? "" : ` ${field}`}`,
      }),
    );
  }
  const selected = await codexSession(
    parsedFlags.data.cwd,
    parsedFlags.data.pid,
    parsedFlags.data.thread,
  );
  if (selected.error !== null)
    return Result.err(new CodexSelectorFailed({ message: selected.error }));
  return Result.ok(selected.session);
}
function parseArguments(argv: string[]) {
  const cli = standardCli(cleyeCli, cliPackage);
  return cli(
    {
      name: "statusline",
      parameters: [],
      strictFlags: true,

      flags: {
        codex: {
          type: Boolean,
          description:
            "Read an exact Codex thread (--thread or CODEX_SESSION_ID)",
        },
        pid: {
          type: String,
          description: "Codex process ID (used to read its cwd)",
        },
        cwd: {
          type: String,
          description:
            "Working directory to match (defaults to the current directory)",
        },
        thread: {
          type: String,
          description: "Interactive Codex thread ID shown in the TUI footer",
        },
        session: {
          type: String,
          description: "Render one discovered session and shared host facts",
        },
      },
    },
    undefined,
    argv,
  );
}
// Empty stdin invocations have no arguments to parse. Keep the CLI library off that hot path;
// every supplied argument, including --help, still goes through the strict Cleye contract.
const emptyFlags: Awaited<ReturnType<typeof parseArguments>>["flags"] = {
  help: undefined,
  codex: undefined,
  pid: undefined,
  cwd: undefined,
  thread: undefined,
  session: undefined,
};

/** Runs one statusline invocation and returns its exit code. */
async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const args =
    argv.length === 0
      ? { flags: emptyFlags, _: { length: 0 } }
      : parseArguments(argv);
  if (args._.length > 0) {
    process.stderr.write("FATAL: statusline takes options only\n");
    return 2;
  }
  // A thread identifies Codex even without --codex.
  const threadMode = args.flags.thread !== undefined;
  if (
    threadMode &&
    (args.flags.thread?.trim() === "" ||
      args.flags.pid !== undefined ||
      args.flags.cwd !== undefined ||
      args.flags.session !== undefined)
  ) {
    process.stderr.write(
      "FATAL: --thread requires a non-empty ID and cannot be combined with --pid, --cwd or --session\n",
    );
    return 2;
  }
  const codexMode = args.flags.codex === true || threadMode;
  if (codexMode && args.flags.session !== undefined) {
    process.stderr.write(
      "FATAL: --codex cannot be combined with --session; use --thread ID\n",
    );
    return 2;
  }
  // --- entry: read stdin JSON, build the dataframe, render, write. Graceful: an invalid/missing
  // JSON payload still renders line 1 (from $PWD, no dataframe needed) plus a hint. ---
  // Runtime floor, checked before anything touches Temporal. Which bun runs this is NOT this
  // repo's choice — Claude Code inherits the PATH of the directory it was launched from, and mise
  // auto_install can re-create an old install there (see mise.toml / doctor's bun-floor). Without
  // this line a sub-1.4 bun throws a ReferenceError and the bar goes silently blank; with it the
  // bar names the cause.
  if (typeof Temporal === "undefined") {
    process.stdout.write(
      `${ESC}[38;5;167mstatusline: bun ${Bun.version} has no Temporal (needs >= 1.4)${RST} ` +
        `${DIM}— which bun: ${Bun.which("bun") ?? "?"} · mise run doctor${RST}`,
    );
    return 0;
  }
  let session: SessionStatus | undefined;
  if (codexMode) {
    const selected = await codexSessionFromFlags(args.flags);
    if (selected.isErr()) {
      process.stderr.write(`FATAL: ${selected.error.message}\n`);
      return 2;
    }
    session = selected.value;
  } else if (
    args.flags.pid !== undefined ||
    args.flags.cwd !== undefined ||
    args.flags.thread !== undefined
  ) {
    process.stderr.write("FATAL: --pid, --cwd and --thread require --codex\n");
    return 2;
  }
  if (!codexMode) {
    const raw = await readInput();
    if (args.flags.session !== undefined && raw === "")
      return renderSelected(args.flags.session);
    if (raw === "") {
      const cwd = args.flags.cwd ?? process.cwd();
      process.stdout.write(await renderDiscovered(cwd));
      return 0;
    }
    // unknown -> ClaudeStatuslineInput at the trust boundary: parsed and normalized by its adapter.
    const json = jsonText.safeParse(raw);
    if (!json.success) {
      process.stdout.write(
        `${coloredHead(promptParts(process.env["PWD"] ?? ""))} ${DIM}v${version}${RST}\n`,
      );
      process.stdout.write(`${DIM}Model: ? | invalid statusline JSON${RST}`);
      return 0;
    }
    const { ClaudeStatuslineInputSchema } =
      await import("#src/adapters/claude-statusline.ts");
    const payload = await ClaudeStatuslineInputSchema.safeParseAsync(json.data);
    if (!payload.success) {
      const issue = payload.error.issues[0];
      const path = (issue?.path ?? []).map(String).join(".");
      const where = path !== "" ? path : "(root)";
      process.stdout.write(
        `${coloredHead(promptParts(process.env["PWD"] ?? ""))} ${DIM}v${version}${RST}\n`,
      );
      process.stdout.write(
        `${DIM}Model: ? | invalid statusline payload: ${where}: ${issue?.message ?? "?"}${RST}`,
      );
      return 0;
    }
    session = payload.data;
    if (
      args.flags.session !== undefined &&
      args.flags.session !== "stdin" &&
      session.sessionId !== args.flags.session
    ) {
      process.stderr.write(
        `FATAL: stdin session does not match --session ${args.flags.session}\n`,
      );
      return 2;
    }
  }
  const current = session ?? {};
  const df = await buildDataframe(current, { codex: codexMode });
  if (!codexMode && session !== undefined)
    df.shells = await scanShells(session.cwd, session.sessionId, {
      projectDir: session.projectDir,
      transcriptPath: session.transcriptPath,
    });
  if (!codexMode && session !== undefined)
    await writeUsageSnapshotAsync(
      {
        rl5: df.rl5,
        rl5Reset: df.rl5Reset,
        rl7: df.rl7,
        rl7Reset: df.rl7Reset,
      },
      Temporal.Now.instant().epochMilliseconds / 1000,
    );
  if (session !== undefined)
    await writeStatuslineFleetSession(
      df.wfOn && session.effort !== undefined
        ? { ...session, effort: `${session.effort}+WF` }
        : session,
      codexMode ? "codex" : "claude",
      codexMode ? undefined : df.sessionName,
      codexMode ? undefined : df.shells,
    );
  process.stdout.write(render(df, { codex: codexMode, layout: "block" }));
  return 0;
}

// A field that lost its time limit leaves its lookup running.
await leave(await main());
