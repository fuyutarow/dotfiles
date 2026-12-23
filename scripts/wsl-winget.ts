import { copyFile, stat } from "node:fs/promises";
import { cli } from "cleye";
import { createConsola } from "consola";
import {
  Result,
  TaggedError,
  matchError,
} from "@dotfiles/shared/src/result.ts";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

const consola = createConsola({ level: 4 });

// The Windows half of the tool declarations: capture what winget manages on the host into
// config/wsl/winget.win.json, or restore the host from it. Consumer: human/agent running
// `mise run wsl:winget:dump` / `mise run wsl:winget:restore`; output is verdict lines.
//
// WHY THIS EXISTS. Brewfile.core and Brewfile.ondemand declare Homebrew tiers for macOS and WSL;
// root Brewfile evaluates their union. The Windows host underneath WSL had no such record:
// 113 winget-managed packages (measured
// 2026-09-11) existed only on the machine, and nothing here could rebuild them. `winget export`
// emits a JSON manifest that `winget import` replays, so the same shape as Brewfile is possible
// — this task is the plumbing that makes it a tracked file rather than a one-off dump.
//
// WHAT IT CANNOT COVER, stated so nobody expects it. `winget export` writes only packages whose
// installed identity resolves in a winget source. On this host 344 entries are installed, 113 are
// winget-managed, and 96 survive export (17 fail source lookup: the tool prints "not available
// from any source" for each — that is winget's contract, not a bug here). Everything else is
// unmanaged: installers run by hand, the NVIDIA display driver (NOT in winget — CUDA is), Nsight,
// MSI leftovers. config/wsl/winget.win.json is the part that is reproducible, not an inventory of the box.
//
// DIRECTION. Both verbs are one-way. `dump` reads the host and writes the repo file; `restore`
// reads the repo file and drives the host. Neither reads the file it is about to write, so there
// is no merge, no reconciliation, and no path by which host state edits the repo silently. Drift
// between the two is visible as a git diff after `dump`, which is the point.
//
// Same interop trap as scripts/wsl-wslconfig.ts: winget.exe is a Windows binary, cwd must be a
// Windows-reachable path or interop complains about the UNC fallback, and every call is bounded
// because that boundary has hung an ssh session before.

const INTEROP_MS = 30_000; // interop measured 0.85-1.92 s; a source refresh can add several s
const EXPORT_MS = 180_000; // export resolves every package against the sources; 91 took ~40 s
const IMPORT_MS = 3_600_000; // import INSTALLS; an hour is a bound, not an estimate

// Each refusal carries the text it prints; `report` in main prints it and returns the exit code.
// Refusals stop the work by returning, never by exiting, so output already in a pipe is flushed.

/** The command line named an argument or verb this tool does not take: printed as FATAL, exit 2. */
class UsageRefused extends TaggedError("UsageRefused")<{ message: string }> {}

/** winget cannot be reached from this WSL distro: the message is the printed line, exit 1. */
class WingetUnreachable extends TaggedError("WingetUnreachable")<{
  message: string;
}> {}

/** A dump stopped before the repo file was written: the message is the printed text, exit 1. */
class DumpRefused extends TaggedError("DumpRefused")<{ message: string }> {}

/** A restore stopped before or during the import: the message is the printed text, exit 1. */
class RestoreRefused extends TaggedError("RestoreRefused")<{
  message: string;
}> {}

/** winget import ran and exited nonzero; restore already printed its output, exit 1. */
class ImportFailed extends TaggedError("ImportFailed")<{ code: number }> {}

type WingetRefusal =
  | UsageRefused
  | WingetUnreachable
  | DumpRefused
  | RestoreRefused
  | ImportFailed;

async function exists(path: string): Promise<boolean> {
  return (
    await Result.tryPromise({ try: () => stat(path), catch: (e: unknown) => e })
  ).isOk();
}

async function run(
  cmd: string[],
  ms: number,
): Promise<{ code: number; out: string; timedOut: boolean }> {
  const sig = AbortSignal.timeout(ms);
  const proc = Bun.spawn(cmd, {
    cwd: "/mnt/c",
    stdout: "pipe",
    stderr: "pipe",
    signal: sig,
  });
  const work = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([out, stderr, code]) => ({ code, out: out + stderr }));
  // Raced against the abort: killing the child does not close a pipe a grandchild holds, so
  // awaiting the drain alone is unbounded (measured in scripts/reclaim-system.ts).
  const aborted = new Promise<null>((resolve) => {
    sig.addEventListener(
      "abort",
      () => {
        resolve(null);
      },
      { once: true },
    );
  });
  const done = await Promise.race([work, aborted]);
  if (done === null) return { code: -1, out: "", timedOut: true };
  return { ...done, out: done.out.replaceAll("\r", ""), timedOut: false };
}

function requireWsl(): Result<void, WingetUnreachable> {
  if (!isWslDistro())
    return Result.err(
      new WingetUnreachable({
        message:
          "not running inside WSL — winget lives on the Windows host, so this runs from its distro",
      }),
    );
  if (Bun.which("wslpath") === null || Bun.which("powershell.exe") === null)
    return Result.err(
      new WingetUnreachable({
        message:
          "wslpath / powershell.exe not reachable — is [interop] enabled in /etc/wsl.conf?",
      }),
    );
  return Result.ok(undefined);
}

// winget.exe is NOT on the WSL PATH, and that is this repo's own doing: the Windows PATH is
// stripped from WSL shells on purpose (zsh/ keeps /mnt/* off PATH so a DrvFs walk never slows
// command lookup). So resolve it from the Windows side — %LOCALAPPDATA%\Microsoft\WindowsApps is
// where the App Installer alias lives — and derive the user, never hardcode one (CLAUDE.md).
// An earlier guard checked `which winget.exe || which wslpath`, which passed on wslpath alone
// and then died at spawn time with "Executable not found". Measured; hence the resolve step.
async function wingetPath(): Promise<Result<string, WingetUnreachable>> {
  const la = await run(
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Write-Output $env:LOCALAPPDATA",
    ],
    INTEROP_MS,
  );
  const win = `${la.out.trim()}\\Microsoft\\WindowsApps\\winget.exe`;
  const w = await run(["wslpath", "-u", win], INTEROP_MS);
  const p = w.out.trim();
  if (p === "" || !(await exists(p)))
    return Result.err(
      new WingetUnreachable({
        message: `winget.exe not found at ${win} — is App Installer (winget) installed on Windows?`,
      }),
    );
  return Result.ok(p);
}

const repoFile = `${process.env["DOTFILES"] ?? `${process.env["HOME"]}/dotfiles`}/config/wsl/winget.win.json`;

// A Windows temp path winget can write to, and the same path as seen from WSL.
async function scratch(): Promise<{ win: string; wsl: string }> {
  const t = await run(
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Write-Output $env:TEMP",
    ],
    INTEROP_MS,
  );
  const win = `${t.out.trim()}\\winget-export.json`;
  const w = await run(["wslpath", "-u", win], INTEROP_MS);
  return { win, wsl: w.out.trim() };
}

const JsonRecord = z.record(z.string(), z.unknown());
const JsonRecordList = z.array(JsonRecord);
const SourceName = z.object({ SourceDetails: z.object({ Name: z.string() }) });
const PackageId = z.object({ PackageIdentifier: z.string() });

// A winget export that is not the expected shape writes nothing (zod first: safeParse, then refuse).
function must<S extends z.ZodType>(
  schema: S,
  value: unknown,
  what: string,
): Result<z.output<S>, DumpRefused> {
  const checked = schema.safeParse(value);
  if (checked.success) return Result.ok(checked.data);
  return Result.err(
    new DumpRefused({
      message: `  ${what} is not the expected shape — nothing written: ${checked.error.message}`,
    }),
  );
}

type SourceEntry = {
  name: string;
  count: number;
  src: Record<string, unknown>;
};

/** One source with its packages sorted by id, so the tracked file diffs by content, not by winget's order. */
function sourceEntry(
  src: Record<string, unknown>,
): Result<SourceEntry, DumpRefused> {
  return Result.gen(function* () {
    const listed = yield* must(
      JsonRecordList,
      src["Packages"],
      "a source's Packages",
    );
    const keyed: { id: string; record: Record<string, unknown> }[] = [];
    for (const record of listed) {
      const { PackageIdentifier: id } = yield* must(
        PackageId,
        record,
        "a package",
      );
      keyed.push({ id, record });
    }
    const packages = keyed
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .map(({ record }) => record);
    const name = yield* must(SourceName, src, "a source");
    return Result.ok({
      name: name.SourceDetails.Name,
      count: packages.length,
      src: { ...src, Packages: packages },
    });
  });
}

/** Each record is spread, never rebuilt from a schema. */
function sourceEntries(
  doc: Record<string, unknown>,
): Result<SourceEntry[], DumpRefused> {
  return Result.gen(function* () {
    const listed = yield* must(
      JsonRecordList.nullish(),
      doc["Sources"],
      "Sources",
    );
    const entries: SourceEntry[] = [];
    for (const src of listed ?? []) entries.push(yield* sourceEntry(src));
    return Result.ok(entries);
  });
}

async function dump(): Promise<Result<void, WingetUnreachable | DumpRefused>> {
  const { win, wsl } = await scratch();
  consola.info(
    "• winget export (resolving every installed package against its source)",
  );
  const winget = await wingetPath();
  if (winget.isErr()) return Result.err(winget.error);
  const r = await run(
    [winget.value, "export", "-o", win, "--accept-source-agreements"],
    EXPORT_MS,
  );
  if (r.timedOut)
    return Result.err(
      new DumpRefused({
        message: `  timed out after ${EXPORT_MS / 1000}s — nothing written`,
      }),
    );
  // winget reports each unmanageable package on its own line; surface the COUNT so a shrinking
  // manifest is explained rather than mistaken for uninstalls.
  const skipped = r.out
    .split("\n")
    .filter((l) =>
      /not available from any source|どのソースからも/u.test(l),
    ).length;
  if (!(await exists(wsl)))
    return Result.err(
      new DumpRefused({
        message: `  winget produced no file (exit ${r.code}):\n${r.out.slice(0, 600)}`,
      }),
    );
  const doc = must(
    jsonOf(JsonRecord),
    await Bun.file(wsl).text(),
    "the export",
  );
  if (doc.isErr()) return Result.err(doc.error);
  const listed = sourceEntries(doc.value);
  if (listed.isErr()) return Result.err(listed.error);
  const sources = listed.value;
  const total = sources.reduce((n, s) => n + s.count, 0);
  const sortedSources = sources.toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  const json =
    doc.value["Sources"] === undefined || doc.value["Sources"] === null
      ? doc.value
      : { ...doc.value, Sources: sortedSources.map((s) => s.src) };
  await Bun.write(repoFile, `${JSON.stringify(json, null, 2)}\n`);
  consola.success(
    `  ${total} packages across ${sortedSources.map((s) => `${s.name}(${s.count})`).join(", ")}`,
  );
  if (skipped > 0) {
    consola.warn(
      `  ${skipped} installed package(s) not exportable (no source resolves them) — winget's limit, not drift`,
    );
  }
  consola.success(`wrote ${repoFile}`);
  consola.info(
    "Review with `git diff config/wsl/winget.win.json`; commit if the change is intended.",
  );
  return Result.ok(undefined);
}

async function restore(
  dryRun: boolean,
): Promise<Result<void, WingetUnreachable | RestoreRefused | ImportFailed>> {
  if (!(await exists(repoFile)))
    return Result.err(
      new RestoreRefused({
        message: `missing ${repoFile} — run \`mise run wsl:winget:dump\` on a configured host first`,
      }),
    );
  const { win, wsl } = await scratch();
  const staged = await Result.tryPromise({
    try: () => copyFile(repoFile, wsl),
    catch: (e: unknown) => e,
  });
  if (staged.isErr())
    return Result.err(
      new RestoreRefused({
        message: `could not stage manifest at ${wsl}: ${String(staged.error)}`,
      }),
    );
  const winget = await wingetPath();
  if (winget.isErr()) return Result.err(winget.error);
  const args = [
    winget.value,
    "import",
    "-i",
    win,
    "--accept-source-agreements",
    "--accept-package-agreements",
    "--ignore-unavailable",
    "--no-upgrade",
  ];
  if (dryRun) {
    consola.info(`[dry-run] would run: ${args.join(" ")}`);
    return Result.ok(undefined);
  }
  consola.info(
    "• winget import — installs anything in the manifest that is missing; never upgrades",
  );
  const r = await run(args, IMPORT_MS);
  if (r.timedOut)
    return Result.err(
      new RestoreRefused({
        message: `  timed out after ${IMPORT_MS / 1000}s — partial install is possible; re-run to continue`,
      }),
    );
  consola.info(r.out.trim().split("\n").slice(-12).join("\n"));
  consola.info(`winget import exit ${r.code}`);
  if (r.code !== 0) return Result.err(new ImportFailed({ code: r.code }));
  return Result.ok(undefined);
}

async function main(): Promise<Result<void, WingetRefusal>> {
  const parsed = cli(
    {
      name: "wsl-winget.ts",
      strictFlags: true,

      parameters: ["<verb>"],
      help: {
        description:
          "dump: capture the Windows host's winget packages into config/wsl/winget.win.json. restore: install what that file lists.",
      },
      flags: { dryRun: { type: Boolean, default: false } },
    },
    undefined,
    Bun.argv.slice(2),
  );
  if (parsed._.length > 1)
    return Result.err(
      new UsageRefused({
        message: `Unexpected argument '${parsed._[1]}'`,
      }),
    );
  // Validate the boundary BEFORE the environment check, so a typo'd verb is exit 2 everywhere
  // and never masked by "not running inside WSL" on a Mac.
  const verb = parsed._.verb;
  if (verb !== "dump" && verb !== "restore")
    return Result.err(
      new UsageRefused({
        message: `verb must be dump or restore, got '${verb}'`,
      }),
    );
  const host = requireWsl();
  if (host.isErr()) return Result.err(host.error);
  const done =
    verb === "dump" ? await dump() : await restore(parsed.flags.dryRun);
  if (done.isErr()) return Result.err(done.error);
  return Result.ok(undefined);
}

/** Prints a refusal as the text it carries and returns the exit code it names. */
function report(error: WingetRefusal): number {
  return matchError(error, {
    UsageRefused: (e) => {
      consola.error(`FATAL: ${e.message}`);
      return 2;
    },
    WingetUnreachable: (e) => {
      consola.error(e.message);
      return 1;
    },
    DumpRefused: (e) => {
      consola.error(e.message);
      return 1;
    },
    RestoreRefused: (e) => {
      consola.error(e.message);
      return 1;
    },
    // restore printed winget's output and its exit line before refusing.
    ImportFailed: () => 1,
  });
}

const attempted = await Result.tryPromise({
  try: main,
  catch: (e: unknown) => e,
});
if (attempted.isErr()) {
  const error = attempted.error;
  consola.error(
    `FATAL: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
} else {
  const result = attempted.value;
  if (result.isErr()) process.exitCode = report(result.error);
}
