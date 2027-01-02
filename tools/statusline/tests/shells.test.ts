import { afterAll, expect, test } from "bun:test";

// The dim "│" a worker row also uses (DIM = Grey39, 241).
const BAR = "\u001B[38;5;241m│\u001B[0m";
// "working" (and "working ·" before a command) also takes the bar's dim grey, as on a worker row.
const WORKING = `${BAR} \u001B[38;5;241mworking\u001B[0m`;
const WORKING_DOT = `${BAR} \u001B[38;5;241mworking ·\u001B[0m`;
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { jsonText } from "#src/zod.ts";
import {
  commandFromWrapper,
  UNRECOGNIZED_WRAPPER,
  compactCommand,
  scanShells,
  shellLines,
} from "#src/shells.ts";
import { render } from "#src/format.ts";
import { ClaudeStatuslineInputSchema } from "#src/adapters/claude-statusline.ts";
import { Result } from "@dotfiles/shared/src/result.ts";

const root = mkdtempSync(join(tmpdir(), "shells-fixture-"));
afterAll(() => {
  const refusedFd = join(root, "proc-refused", "21", "fd");
  // executable-ok: restores a folder so that it can be removed
  if (existsSync(refusedFd)) chmodSync(refusedFd, 0o755);
  rmSync(root, { recursive: true, force: true });
});
const uid = process.getuid?.() ?? 0;
const cwd = "/project";
const sid = "abc-123";
const tasks = join(root, `claude-${uid}`, "-project", sid, "tasks");
const proc = join(root, "proc");
mkdirSync(tasks, { recursive: true });
mkdirSync(proc, { recursive: true });
const output = join(tasks, "running.output");
writeFileSync(output, "");
writeFileSync(join(tasks, "finished.output"), "");
for (const pid of ["10", "11"]) {
  mkdirSync(join(proc, pid, "fd"), { recursive: true });
  mkdirSync(join(proc, pid, "fdinfo"));
  symlinkSync(output, join(proc, pid, "fd", "1"));
  writeFileSync(join(proc, pid, "fdinfo", "1"), "flags:\t0100001\n");
}
const options = {
  proc,
  temp: root,
  uid,
  now: statSync(output).birthtimeMs + 90_000,
};

test("one row per writing task, not per holder; finished tasks absent", async () => {
  const scan = await scanShells(cwd, sid, options);
  expect(scan).toStrictEqual({
    kind: "known",
    rows: [{ id: "running", seconds: 90 }],
  });
  expect(shellLines(scan)).toBe(`sh_running 1m30s ${WORKING}`);
  const frame = {
    cwd,
    model: "?",
    wfOn: false,
    rc: "off" as const,
    rlModel: [],
    vram: undefined,
    disks: Result.ok([]),
    cpuPct: Result.ok(0),
    ram: Result.ok({ frac: "0/1G", pct: 0 }),
    shells: scan,
  };
  expect(render(frame, { layout: "block" })).toContain("sh_running 1m30s");
});
// Live cause: Claude Code names the task directory after the project root, so a shell
// whose cwd is a subdirectory must be looked up under the project_dir slug.
test("cwd in a subdirectory finds the shells under the project_dir slug", async () => {
  const subCwd = "/project/sub/dir";
  // Under the cwd slug there is no task directory, which reads as no shells at all.
  const without = await scanShells(subCwd, sid, options);
  expect(without).toStrictEqual({ kind: "known", rows: [] });
  const scan = await scanShells(subCwd, sid, {
    ...options,
    projectDir: "/project",
  });
  expect(scan).toStrictEqual({
    kind: "known",
    rows: [{ id: "running", seconds: 90 }],
  });
});
test("absent or empty project_dir falls back to cwd; cwd equal to project_dir is unchanged", async () => {
  const expected = {
    kind: "known" as const,
    rows: [{ id: "running", seconds: 90 }],
  };
  expect(
    await scanShells(cwd, sid, { ...options, projectDir: undefined }),
  ).toStrictEqual(expected);
  expect(
    await scanShells(cwd, sid, { ...options, projectDir: "" }),
  ).toStrictEqual(expected);
  expect(
    await scanShells(cwd, sid, { ...options, projectDir: cwd }),
  ).toStrictEqual(expected);
});
const parse = (workspace: unknown) =>
  ClaudeStatuslineInputSchema.safeParseAsync({
    cwd: "/p/root/sub/dir",
    session_id: sid,
    workspace,
  });

test("the Claude status JSON's workspace.project_dir reaches the session as projectDir", async () => {
  const set = await parse({
    current_dir: "/p/root/sub/dir",
    project_dir: "/p/root",
  });
  expect(set.success && set.data.projectDir).toBe("/p/root");
  const absent = await parse({ current_dir: "/p/root/sub/dir" });
  expect(absent.success && absent.data.projectDir).toBeUndefined();
  const empty = await parse({ project_dir: "" });
  expect(empty.success && empty.data.projectDir).toBeUndefined();
});
test("read-only holders do not create running rows", async () => {
  writeFileSync(join(proc, "10", "fdinfo", "1"), "flags:\t0100000\n");
  writeFileSync(join(proc, "11", "fdinfo", "1"), "flags:\t0100000\n");
  const scan = await scanShells(cwd, sid, options);
  expect(scan).toStrictEqual({ kind: "known", rows: [] });
  expect(shellLines(scan)).toBe("");
});
test("unreadable source remains unknown", async () => {
  const scan = await scanShells(cwd, sid, {
    ...options,
    proc: join(root, "missing"),
  });
  expect(shellLines(scan)).toBe("shells: unknown (/proc unreadable: ENOENT)");
});
test("every unknown names its cause", async () => {
  expect(await scanShells(undefined, sid, options)).toStrictEqual({
    kind: "unknown",
    reason: "session cwd unknown",
  });
  expect(await scanShells(cwd, undefined, options)).toStrictEqual({
    kind: "unknown",
    reason: "session id unknown",
  });
  expect(shellLines(await scanShells(cwd, "../x", options))).toBe(
    "shells: unknown (session id has characters outside [a-zA-Z0-9-])",
  );
});
// The task directory is never listed, so its size cannot hide a running shell.
test("a tasks directory over the old 2048-entry cap still shows its running shell", async () => {
  const bigRoot = join(root, "big");
  const bigTasks = join(bigRoot, `claude-${uid}`, "-project", sid, "tasks");
  mkdirSync(bigTasks, { recursive: true });
  for (let i = 0; i < 3000; i += 1)
    writeFileSync(join(bigTasks, `done-${i}.output`), "");
  const held = join(bigTasks, "running.output");
  writeFileSync(held, "");
  const bigProc = join(bigRoot, "proc");
  mkdirSync(join(bigProc, "50", "fd"), { recursive: true });
  mkdirSync(join(bigProc, "50", "fdinfo"));
  symlinkSync(held, join(bigProc, "50", "fd", "1"));
  writeFileSync(join(bigProc, "50", "fdinfo", "1"), "flags:\t0100001\n");
  const scan = await scanShells(cwd, sid, {
    proc: bigProc,
    temp: bigRoot,
    uid,
    now: statSync(held).birthtimeMs + 90_000,
  });
  expect(scan.kind).toBe("known");
  expect(shellLines(scan)).toBe(`sh_running 1m30s ${WORKING}`);
});
test("a /proc listing over the cap is unknown with its reason", async () => {
  const capProc = join(root, "proc-pid-cap");
  mkdirSync(capProc, { recursive: true });
  for (let pid = 1; pid <= 4; pid += 1) mkdirSync(join(capProc, String(pid)));
  // Four entries: one over a limit of three is unknown, exactly the limit of four is known.
  expect(
    shellLines(
      await scanShells(cwd, sid, { ...options, proc: capProc, pidLimit: 3 }),
    ),
  ).toBe("shells: unknown (/proc has more than 3 entries)");
  expect(
    (await scanShells(cwd, sid, { ...options, proc: capProc, pidLimit: 4 }))
      .kind,
  ).toBe("known");
});
// Live cause: /proc/<pid>/fd of a non-dumpable same-UID process (sshd-session,
// ssh-agent) is refused with EACCES; that used to turn the whole scan unknown.
test.skipIf(uid === 0)(
  "refused non-dumpable process is skipped, writer row kept",
  async () => {
    const refusedProc = join(root, "proc-refused");
    mkdirSync(join(refusedProc, "20", "fd"), { recursive: true });
    mkdirSync(join(refusedProc, "20", "fdinfo"));
    symlinkSync(output, join(refusedProc, "20", "fd", "1"));
    writeFileSync(join(refusedProc, "20", "fdinfo", "1"), "flags:\t0100001\n");
    mkdirSync(join(refusedProc, "21", "fd"), { recursive: true });
    chmodSync(join(refusedProc, "21", "fd"), 0o000);
    const scan = await scanShells(cwd, sid, { ...options, proc: refusedProc });
    expect(scan).toStrictEqual({
      kind: "known",
      rows: [{ id: "running", seconds: 90 }],
    });
  },
);
// Over FD_LIMIT (256) descriptors: the process is skipped (documented blind spot),
// the scan stays known, and a holder in a small process still renders.
test("over-cap descriptor list is skipped, other holders still render", async () => {
  const capProc = join(root, "proc-cap");
  mkdirSync(join(capProc, "30", "fd"), { recursive: true });
  for (let fd = 0; fd <= 256; fd += 1)
    symlinkSync("/dev/null", join(capProc, "30", "fd", String(fd)));
  mkdirSync(join(capProc, "31", "fd"), { recursive: true });
  mkdirSync(join(capProc, "31", "fdinfo"));
  symlinkSync(output, join(capProc, "31", "fd", "1"));
  writeFileSync(join(capProc, "31", "fdinfo", "1"), "flags:\t0100001\n");
  const scan = await scanShells(cwd, sid, { ...options, proc: capProc });
  expect(scan).toStrictEqual({
    kind: "known",
    rows: [{ id: "running", seconds: 90 }],
  });
});

const wrapperArgv = (command: string) =>
  `/usr/bin/zsh -c source /home/fuyu/.claude/shell-snapshots/snapshot-zsh-1-x.sh 2>/dev/null || true && setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true && eval '${command}' < /dev/null && pwd -P >| /tmp/claude-1000/-home-fuyu-dotfiles/cwd-1.txt`;
const dispatch =
  "bun /tmp/claude-1000/-home-fuyu-dotfiles/2c05f20d-6268-446b-96dd-bb19296924e5/scratchpad/dispatch-when-calm.ts /home/fuyu/dotfiles/.agents/tickets/mise-gc-task-dotfiles-1110.md";

test("wrapper argv yields the user's command; the wrapper text is stripped", () => {
  expect(commandFromWrapper(wrapperArgv(dispatch))).toBe(dispatch);
  expect(commandFromWrapper(wrapperArgv("echo 'it'\\''s'"))).toBe(
    "echo 'it's'",
  );
  expect(commandFromWrapper("/usr/bin/zsh -c sleep 100")).toBeUndefined();
  expect(
    commandFromWrapper(
      "/usr/bin/zsh -c source /home/x/shell-snapshots/s.sh && eval 'sleep 1'",
    ),
  ).toBe(UNRECOGNIZED_WRAPPER);
});

// The wrapper Claude Code wrote from 2026-12 (observed on pid 25768, 2026-12-08): a `'eval' 'case …'`
// LD_LIBRARY_PATH prelude, '"'"' quoting, and no `< /dev/null` before the tail.
const wrapperArgv2612 = (quoted: string) =>
  `/usr/bin/zsh -c source /home/fuyu/.claude/shell-snapshots/snapshot-zsh-1-x.sh 2>/dev/null || true && { 'eval' 'case ":\${LD_LIBRARY_PATH:-/}:" in *) :;; esac' 2>/dev/null || :; } && eval '${quoted}' && pwd -P >| /tmp/claude-0d60-cwd`;

test("the 2026-12 wrapper yields its command, unquoted", () => {
  expect(
    commandFromWrapper(
      wrapperArgv2612(
        `for i in 1 2; do cut -d'"'"' '"'"' -f1 /proc/loadavg; done`,
      ),
    ),
  ).toBe("for i in 1 2; do cut -d' ' -f1 /proc/loadavg; done");
});

test("an unrecognized wrapper is shown as such, not as a row without a command", () => {
  const line = shellLines(
    {
      kind: "known",
      rows: [{ id: "abc", seconds: 5, commandUnrecognized: true }],
    },
    120,
  );
  expect(line).toContain("$ ");
  expect(line).toContain("(Claude Code wrapper not recognized)");
});

test("a readable wrapper labels its row; a plain holder keeps the task id", async () => {
  const cmdProc = join(root, "proc-cmd");
  mkdirSync(join(cmdProc, "40", "fd"), { recursive: true });
  mkdirSync(join(cmdProc, "40", "fdinfo"));
  symlinkSync(output, join(cmdProc, "40", "fd", "1"));
  writeFileSync(join(cmdProc, "40", "fdinfo", "1"), "flags:\t0100001\n");
  writeFileSync(join(cmdProc, "40", "cmdline"), wrapperArgv(dispatch));
  mkdirSync(join(cmdProc, "41", "fd"), { recursive: true });
  mkdirSync(join(cmdProc, "41", "fdinfo"));
  symlinkSync(output, join(cmdProc, "41", "fd", "1"));
  writeFileSync(join(cmdProc, "41", "fdinfo", "1"), "flags:\t0100001\n");
  writeFileSync(join(cmdProc, "41", "cmdline"), "sleep\u0000100\u0000");
  const scan = await scanShells(cwd, sid, { ...options, proc: cmdProc });
  expect(scan).toStrictEqual({
    kind: "known",
    rows: [
      {
        id: "running",
        seconds: 90,
        command: dispatch,
      },
    ],
  });
  expect(shellLines(scan, 200)).toBe(
    `sh_running 1m30s ${WORKING_DOT} $ bun dispatch-when-calm.ts mise-gc-task-dotfiles-1110.md`,
  );
});

test("compaction shortens paths, cuts at whole tokens, and never inside one", () => {
  const long =
    "bun /a/b/dispatch-when-calm.ts /home/fuyu/x/mise-gc-task-dotfiles-1110.md";
  expect(compactCommand(long, 200)).toBe(
    "bun dispatch-when-calm.ts mise-gc-task-dotfiles-1110.md",
  );
  expect(compactCommand(long, 40)).toBe("bun dispatch-when-calm.ts …");
  expect(compactCommand(long, 20)).toBe("bun …");
  expect(compactCommand(long, 3)).toBeUndefined();
  expect(compactCommand("'/x/y/a.md'", 40)).toBe("'a.md'");
  expect(compactCommand("cd /", 40)).toBe("cd /");
  const shortTokens = [
    "bun",
    "dispatch-when-calm.ts",
    "mise-gc-task-dotfiles-1110.md",
  ];
  for (const budget of [4, 10, 25, 33, 60]) {
    const label = compactCommand(long, budget);
    if (label === undefined) continue;
    expect(Array.from(label).length).toBeLessThanOrEqual(budget);
    // Whatever survives is a whole-token prefix of the shortened command.
    const kept = label.replace(/ …$/u, "");
    expect(
      shortTokens.some(
        (_, k) => shortTokens.slice(0, k + 1).join(" ") === kept,
      ),
    ).toBe(true);
  }
});

test("task prefixes distinguish identical commands and command budgets include the prefix", () => {
  const scan = {
    kind: "known" as const,
    rows: [
      { id: "aaa", seconds: 120, command: dispatch },
      { id: "bbb", seconds: 5, command: dispatch },
      { id: "ccc", seconds: 9, command: "sleep 100" },
      { id: "ddd", seconds: 9 },
    ],
  };
  const wide = shellLines(scan, 200).split("\n");
  // Same shape as a worker row: a dim "│", then "working · $ <command>".
  expect(wide).toStrictEqual([
    `sh_aaa 2m00s ${WORKING_DOT} $ bun dispatch-when-calm.ts mise-gc-task-dotfiles-1110.md`,
    `sh_bbb 0m05s ${WORKING_DOT} $ bun dispatch-when-calm.ts mise-gc-task-dotfiles-1110.md`,
    `sh_ccc 0m09s ${WORKING_DOT} $ sleep 100`,
    `sh_ddd 0m09s ${WORKING}`,
  ]);
  const narrow = shellLines(scan, 60).split("\n");
  expect(narrow[0]).toBe(
    `sh_aaa 2m00s ${WORKING_DOT} $ bun dispatch-when-calm.ts …`,
  );
  expect(narrow[2]).toBe(`sh_ccc 0m09s ${WORKING_DOT} $ sleep 100`);
  for (const line of narrow)
    expect(Array.from(Bun.stripANSI(line)).length).toBeLessThanOrEqual(60);
  expect(shellLines(scan, 21).split("\n")[0]).toBe("sh_aaa 2m00s");
  expect(shellLines(scan, 22).split("\n")[0]).toBe(`sh_aaa 2m00s ${WORKING}`);
  expect(shellLines(scan, 31).split("\n")[0]).toBe(`sh_aaa 2m00s ${WORKING}`);
  expect(shellLines(scan, 32).split("\n")[0]).toBe(
    `sh_aaa 2m00s ${WORKING_DOT} $ bun …`,
  );
});

test("shell rows align as columns: ages right-aligned so every bar lines up", () => {
  const scan = {
    kind: "known" as const,
    rows: [
      { id: "b9dkpyhnd", seconds: 779, command: "sleep 100" },
      { id: "b24m8qj5g", seconds: 135, command: "sleep 100" },
      { id: "short", seconds: 60 },
    ],
  };
  const lines = shellLines(scan, 200)
    .split("\n")
    .map((line) => Bun.stripANSI(line));
  expect(lines).toStrictEqual([
    "sh_b9dkpyhnd 12m59s │ working · $ sleep 100",
    "sh_b24m8qj5g  2m15s │ working · $ sleep 100",
    "sh_short      1m00s │ working",
  ]);
  const bars = lines.map((line) => line.indexOf("│"));
  expect(new Set(bars).size).toBe(1);
});

/** One transcript pair: the Bash tool_use with `description`, and the result naming `task`. */
function transcriptPair(use: string, task: string, description: string) {
  return [
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: use,
            name: "Bash",
            input: {
              command: "sleep 100",
              description,
              run_in_background: true,
            },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            tool_use_id: use,
            type: "tool_result",
            content: `Command running in background with ID: ${task}.`,
          },
        ],
      },
      toolUseResult: { stdout: "", backgroundTaskId: task },
    }),
  ];
}

test("a running shell's description comes from the Bash call that started it", async () => {
  // Its own task file and holder: earlier tests rewrite the shared proc fixture.
  const described = join(tasks, "described.output");
  writeFileSync(described, "");
  const descProc = join(root, "proc-described");
  mkdirSync(join(descProc, "30", "fd"), { recursive: true });
  mkdirSync(join(descProc, "30", "fdinfo"));
  symlinkSync(described, join(descProc, "30", "fd", "1"));
  writeFileSync(join(descProc, "30", "fdinfo", "1"), "flags:\t0100001\n");
  const descOptions = {
    proc: descProc,
    temp: root,
    uid,
    now: statSync(described).birthtimeMs + 90_000,
    descriptionCache: join(root, "desc-cache-a.json"),
  };
  const transcript = join(root, "transcript.jsonl");
  writeFileSync(
    transcript,
    [
      "not json",
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "hi" },
      }),
      ...transcriptPair("toolu_other", "finished", "Earlier unrelated job"),
      ...transcriptPair(
        "toolu_run",
        "described",
        "Run   the\nstatusline tests",
      ),
    ].join("\n") + "\n",
  );
  const scan = await scanShells(cwd, sid, {
    ...descOptions,
    transcriptPath: transcript,
  });
  expect(scan).toStrictEqual({
    kind: "known",
    rows: [
      { id: "described", seconds: 90, description: "Run the statusline tests" },
    ],
  });
  expect(shellLines(scan, 200)).toBe(
    `sh_described 1m30s \u001B[38;5;241mRun the statusline tests\u001B[0m ${WORKING}`,
  );
  // A missing or unreadable transcript drops the label, never the row.
  expect(
    await scanShells(cwd, sid, {
      ...descOptions,
      descriptionCache: join(root, "desc-cache-b.json"),
      transcriptPath: join(root, "absent.jsonl"),
    }),
  ).toStrictEqual({ kind: "known", rows: [{ id: "described", seconds: 90 }] });
  // A described shell is remembered: the next render labels it without the transcript, and the
  // cache keeps only running ids (the finished "Earlier unrelated job" was never stored).
  expect(
    await scanShells(cwd, sid, {
      ...descOptions,
      transcriptPath: join(root, "absent.jsonl"),
    }),
  ).toStrictEqual(scan);
  expect(
    jsonText.safeParse(readFileSync(join(root, "desc-cache-a.json"), "utf8"))
      .data,
  ).toStrictEqual({ described: "Run the statusline tests" });
  // The absent-transcript scan searched a 90 s old shell and found nothing: remembered as "",
  // so it is not searched again; a shell younger than 30 s would have been left to search later.
  expect(
    jsonText.safeParse(readFileSync(join(root, "desc-cache-b.json"), "utf8"))
      .data,
  ).toStrictEqual({ described: "" });
  expect(
    await scanShells(cwd, sid, {
      ...descOptions,
      descriptionCache: join(root, "desc-cache-c.json"),
      now: statSync(described).birthtimeMs + 5_000,
      transcriptPath: join(root, "absent.jsonl"),
    }),
  ).toStrictEqual({ kind: "known", rows: [{ id: "described", seconds: 5 }] });
  expect(existsSync(join(root, "desc-cache-c.json"))).toBe(false);
});

test("descriptions pad to one column, cut with an ellipsis, and count wide characters", () => {
  const scan = {
    kind: "known" as const,
    rows: [
      {
        id: "aaa",
        seconds: 120,
        command: "sleep 100",
        description: "Run tests",
      },
      { id: "bbb", seconds: 5, description: "移行の検証を流す" },
      { id: "ccc", seconds: 9, command: "sleep 100" },
      {
        id: "ddd",
        seconds: 9,
        description:
          "A very long description that certainly does not fit the description column",
      },
    ],
  };
  const lines = shellLines(scan, 200)
    .split("\n")
    .map((line) => Bun.stripANSI(line));
  expect(lines[0]).toStartWith("sh_aaa 2m00s Run tests ");
  expect(lines[0]).toEndWith("│ working · $ sleep 100");
  expect(lines[1]).toStartWith("sh_bbb 0m05s 移行の検証を流す ");
  expect(lines[3]).toContain("…");
  // Every bar sits in the same terminal cell, wide characters included.
  const barCells = lines.map((line) =>
    Bun.stringWidth(line.slice(0, line.indexOf("│"))),
  );
  expect(new Set(barCells).size).toBe(1);
  // Too narrow for any description: the rows fall back to the undescribed form.
  expect(Bun.stripANSI(shellLines(scan, 30).split("\n")[0] ?? "")).toBe(
    "sh_aaa 2m00s │ working",
  );
});
// A new session has not started a background shell yet, so Claude Code has not created its task
// directory: that is zero shells, never `shells: unknown`.
test("a session with no task directory yet has no shells", async () => {
  expect(await scanShells(cwd, "new-session", options)).toStrictEqual({
    kind: "known",
    rows: [],
  });
});
