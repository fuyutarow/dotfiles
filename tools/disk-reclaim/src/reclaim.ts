#!/usr/bin/env bun
// Consumer: humans (tables) and machine callers (one JSON document).
import { cli as cleyeCli, command } from "cleye";
import { standardCli } from "@dotfiles/shared/src/cli.ts";
import cliPackage from "#root/package.json" with { type: "json" };
import { resolve } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { z } from "@dotfiles/shared/src/zod.ts";
import { loadConfig, plan, run, type EngineOptions } from "#src/engine.ts";
import { Plan, Tier } from "#src/model.ts";
import { errorMessage, readReceipts } from "#src/receipt.ts";
import {
  freeGraveyard,
  freeResult,
  freeExit,
  requestedBytes,
} from "#src/free.ts";
import { ProgressReporter } from "#src/lib/progress.ts";
import { readHeadroom } from "#src/storage.ts";
import { registry, type Context, type Target } from "#src/targets/index.ts";
import { workerMutationRefusal } from "#src/lib/worker-guard.ts";
import { wslStorageSnapshot, wslReturnReport } from "#src/host-return.ts";
import { cachePlanReport } from "#src/report.ts";
import { recordsFromPlan, type ReclaimRecord } from "#src/records.ts";
import {
  resolveProcRoot,
  processDecisionText,
  summarizeProcessFailures,
} from "#src/lib/procs.ts";

const cli = standardCli(cleyeCli, cliPackage);

const flags = {
  target: {
    type: [String] satisfies [StringConstructor],
    description: "Select a target (repeatable)",
  },
  host: { type: String, description: "Windows host SSH alias (default r99)" },
  json: {
    type: Boolean,
    default: false,
    description: "Write exactly one JSON document",
  },
  tier: { type: String, description: "Select a decision tier" },
  all: {
    type: Boolean,
    default: false,
    description: "Plan all registered targets",
  },
  yes: {
    type: Boolean,
    default: false,
    description:
      "Authorize run; exit 1 if any target fails (2 for invocation errors)",
  },
  underPressure: {
    type: Boolean,
    default: false,
    description:
      "Allow recent graveyard entries past the 10-minute undo window when the host is below deny",
  },
  only: {
    type: String,
    description:
      "Limit rip-expire and tmpfs to one absolute subtree (for example a graveyard subtree)",
  },
  noProgress: {
    type: Boolean,
    default: false,
    description: "Disable stderr progress",
  },
  verbose: {
    type: Boolean,
    default: false,
    description: "Include per-process probe details",
  },
  stopOnError: {
    type: Boolean,
    default: false,
    description: "Stop this target after its first candidate failure",
  },
  last: { type: Number, default: 10, description: "Number of latest receipts" },
};
const usageExit = (code: number) => {
  if (code === 1) process.exitCode = 2;
};
const common = { strictFlags: true };
const planFlags = {
  target: flags.target,
  host: flags.host,
  json: flags.json,
  tier: flags.tier,
  all: flags.all,
  only: flags.only,
  noProgress: flags.noProgress,
  verbose: flags.verbose,
};
const parsedFlags = z.object({
  target: z.array(z.string()).default([]),
  host: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)
    .optional(),
  json: z.boolean().default(false),
  tier: z.string().optional(),
  all: z.boolean().default(false),
  yes: z.boolean().default(false),
  underPressure: z.boolean().default(false),
  only: z.string().min(1).optional(),
  noProgress: z.boolean().default(false),
  verbose: z.boolean().default(false),
  stopOnError: z.boolean().default(false),
  last: z.number().default(10),
});
const commands = [
  command({
    ...common,
    name: "free",
    parameters: ["[size...]"],
    strictFlags: false,
    flags: {},
    help: {
      description:
        "Unlink SIZE of eligible rip graveyard payloads, oldest first; always JSON.",
    },
  }),
  command({
    ...common,
    name: "plan",
    parameters: ["[targets...]"],
    flags: planFlags,
  }),
  command({
    ...common,
    name: "run",
    parameters: ["[targets...]"],
    flags: {
      host: flags.host,
      json: flags.json,
      tier: flags.tier,
      yes: flags.yes,
      underPressure: flags.underPressure,
      only: flags.only,
      noProgress: flags.noProgress,
      verbose: flags.verbose,
      stopOnError: flags.stopOnError,
    },
  }),
  command({
    ...common,
    name: "targets",
    parameters: [],
    flags: { json: flags.json },
  }),
  command({
    ...common,
    name: "receipts",
    parameters: [],
    flags: { json: flags.json, last: flags.last },
  }),
];
const print = (value: unknown, human: string, json: boolean): void => {
  process.stdout.write(`${json ? JSON.stringify(value) : human}\n`);
};
const safeStderr = (message: string) =>
  message
    .split("")
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code <= 159) ? " " : character;
    })
    .join("");
const fail = (message: string): number => {
  process.stderr.write(`disk-reclaim: ${safeStderr(message)}\n`);
  return 2;
};

function planTable(value: Plan): string {
  const lines = ["TARGET\tTIER\tVERDICT\tPATH\tBYTES\tREASON"];
  for (const target of value.targets) {
    if (target.exit === 1 || !target.available)
      process.stderr.write(
        `disk-reclaim: ${target.exit === 1 ? "FAILED" : "SKIP"} ${target.name}: ${target.skip_reason ?? "unavailable"}\n`,
      );
    lines.push(
      ...target.candidates.map(
        (c) =>
          `${target.name}\t${target.tier}\t${c.verdict}\t${c.path ?? "-"}\t${c.bytes ?? "-"}\t${processDecisionText(c.reason)}`,
      ),
    );
  }
  lines.push("", "SUMMARY\tCANDIDATES\tFOUND BYTES\tFREED BYTES\tEXIT");
  for (const target of value.targets)
    lines.push(
      `${target.name}\t${target.candidates.length}\t${target.candidates.reduce((sum, c) => sum + (c.bytes ?? 0), 0)}\t${target.candidates.reduce((sum, c) => sum + (c.result?.bytes_freed ?? 0), 0)}\t${target.exit ?? "preview"}`,
    );
  return lines.join("\n");
}

function reportProcessDiagnostics(
  value: Plan,
  details: Set<string>,
  verbose: boolean,
): void {
  const texts = value.targets.flatMap((target) =>
    target.candidates.flatMap((candidate) => [
      candidate.reason,
      ...candidate.checks.map((check) => check.detail),
    ]),
  );
  const fragments = texts
    .join("; ")
    .split("; ")
    .filter(
      (detail) => detail.includes("pid ") && /\b(EACCES|EPERM)\b/u.test(detail),
    );
  for (const detail of fragments)
    details.add(detail.slice(detail.indexOf("pid ")));
  const held = value.targets
    .filter((target) =>
      target.candidates.some(
        (candidate) =>
          candidate.verdict === "ASK" &&
          /process|open-path|environ/iu.test(candidate.reason),
      ),
    )
    .map((target) => target.name);
  const effect =
    held.length === 0
      ? "no targets held back by unreadable process evidence"
      : `ASK targets: ${held.join(", ")}; see candidate reasons`;
  writeProcessDiagnostics(details, verbose, effect);
}

function writeProcessDiagnostics(
  details: Set<string>,
  verbose: boolean,
  effect: string,
): void {
  for (const summary of summarizeProcessFailures([...details]))
    process.stderr.write(`${safeStderr(`${summary}; ${effect}`)}\n`);
  if (verbose)
    for (const detail of details)
      process.stderr.write(`${safeStderr(detail)}\n`);
}

// Plan-only candidates without a path never become JSONL records, so stdout alone
// would hide the finding; they are named on stderr like FAILED and SKIP.
export function planOnlyNotices(value: Plan): string[] {
  return value.targets
    .filter((target) => target.tier === "plan-only")
    .flatMap((target) =>
      target.candidates
        .filter((c) => c.path === null)
        .map(
          (c) =>
            `disk-reclaim: PLAN ${safeStderr(target.name)} ${c.verdict}: ${safeStderr(c.reason)}`,
        ),
    );
}

function outputPlan(
  value: Plan,
  records: ReclaimRecord[],
  mode: "json" | "jsonl" | "human",
): void {
  if (mode === "json") {
    print(value, planTable(value), true);
    return;
  }
  if (mode === "jsonl") {
    for (const target of value.targets.filter((row) => row.exit === 1))
      process.stderr.write(
        `disk-reclaim: FAILED ${target.name}: ${safeStderr(target.skip_reason ?? "target failed")}\n`,
      );
    for (const line of planOnlyNotices(value))
      process.stderr.write(`${line}\n`);
    process.stdout.write(
      `${records.map((record) => JSON.stringify(record)).join("\n")}${records.length === 0 ? "" : "\n"}`,
    );
    return;
  }
  print(value, planTable(value), false);
}

export async function main(
  argv = process.argv.slice(2),
  targets: Target[] = registry,
  dependencies: Pick<EngineOptions, "captureLiveness"> = {},
): Promise<number> {
  // Cleye exits 1 for parser errors; reclaim reserves 1 for partial action failure.

  process.on("exit", usageExit);
  const parsed = cli(
    {
      ...common,
      name: "disk-reclaim",
      version: "1.2.0",
      parameters: ["[targets...]"],
      commands,
      flags: planFlags,
      help: {
        description:
          "Plan safe disk reclamation as JSONL; run acts on the named targets.",
      },
    },
    undefined,
    argv,
  );
  process.removeListener("exit", usageExit);
  if (parsed.command === "free") {
    const input =
      parsed._.length === 1 && Object.keys(parsed.unknownFlags).length === 0
        ? String(parsed._[0])
        : undefined;
    const loaded = loadConfig();
    let result = freeResult(requestedBytes(input));
    const refusal = workerMutationRefusal();
    if (requestedBytes(input) === null) {
      result.errors.push(
        "free requires exactly one positive SIZE with KiB/MiB/GiB/TiB or KB/MB/GB/TB; flags are not supported",
      );
    } else if (loaded.config === null || refusal !== null) {
      result.outcome = "failed";
      result.errors.push(refusal ?? loaded.error ?? "invalid config");
    } else result = await freeGraveyard(input, { config: loaded.config });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return freeExit(result);
  }
  const validatedFlags = parsedFlags.safeParse(parsed.flags);
  if (!validatedFlags.success) return fail(validatedFlags.error.message);
  const f = validatedFlags.data;
  const selectedCommand = parsed.command;
  if (selectedCommand === "run") {
    const refusal = workerMutationRefusal();
    if (refusal !== null) return fail(refusal);
  }
  const p = parsed;
  if (["targets", "receipts"].includes(selectedCommand ?? "") && p._.length > 0)
    return fail("unexpected positional arguments");
  if (selectedCommand === "receipts") {
    if (!Number.isSafeInteger(f.last) || f.last < 0)
      return fail("--last must be a non-negative integer");
    const result = readReceipts(f.last);
    if (result.errors.length > 0) return fail(result.errors.join("; "));
    print(
      result.receipts,
      [
        "NAME\tENDED\tEXIT\tFREE BEFORE\tFREE AFTER\tOUTPUT",
        ...result.receipts.map(
          (r) =>
            `${r.name}\t${r.ended}\t${r.exit}\t${r.free_before}\t${r.free_after}\t${r.output ?? "-"}`,
        ),
      ].join("\n"),
      f.json,
    );
    return 0;
  }
  const loaded = loadConfig();
  if (loaded.config === null) return fail(loaded.error);
  const progressTty =
    !f.json &&
    (process.env["CI"] ?? "") === "" &&
    process.env["TERM"] !== "dumb" &&
    process.stdout.isTTY &&
    process.stderr.isTTY;
  const progressReporter = new ProgressReporter({ tty: progressTty });
  const cancellation = new AbortController();
  let cancelledWith: 130 | 143 | undefined;
  const completedPaths: string[] = [];
  let interruptCount = 0;
  let activePhase = "scan";
  const processDetails = new Set<string>();
  const deleted = new Map<
    string,
    Map<string, { entries: number; bytes: number }>
  >();
  let preflight = true;
  const lastScanReport = new Map<string, number>();
  const reportProgress = (
    target: string,
    root: string,
    entries: number,
    bytes: number,
    done = false,
    phase: "scan" | "delete" = "scan",
    totalBytes?: number,
  ): void => {
    activePhase = phase === "delete" ? "deletion" : "scan";
    if (
      !progressTty &&
      !f.noProgress &&
      phase === "scan" &&
      entries > 0 &&
      performance.now() - (lastScanReport.get(target) ?? 0) >= 2000
    ) {
      lastScanReport.set(target, performance.now());
      process.stderr.write(
        `disk-reclaim: ${safeStderr(target)}: scanned ${entries} entries, ${bytes} bytes\n`,
      );
    }
    if (preflight) {
      progressReporter.update({
        id: "preflight",
        task: "storage/procs",
        entries: 0,
        bytes: 0,
        done: true,
      });
      preflight = false;
    }
    if (phase === "delete" && target !== root) {
      const paths =
        deleted.get(target) ??
        new Map<string, { entries: number; bytes: number }>();
      paths.set(root, { entries, bytes });
      deleted.set(target, paths);
      const totals = [...paths.values()].reduce(
        (sum, path) => ({
          entries: sum.entries + path.entries,
          bytes: sum.bytes + path.bytes,
        }),
        { entries: 0, bytes: 0 },
      );
      progressReporter.report(
        target,
        phase,
        totals.entries,
        totals.bytes,
        false,
        totalBytes === undefined
          ? undefined
          : totals.bytes - bytes + totalBytes,
      );
      return;
    }
    progressReporter.report(target, phase, entries, bytes, done, totalBytes);
  };
  const context: Context = {
    signal: cancellation.signal,
    ...(f.host === undefined ? {} : { host: f.host }),
    mode: "plan",
    explicit: false,
    progress: !f.noProgress,
    progressTty,
    reportProgress: f.noProgress ? undefined : reportProgress,
    config: loaded.config,
    procDir: resolveProcRoot(),
    verbose: f.verbose,
    only: f.only === undefined ? undefined : resolve(f.only),
    reportActivity: (unit, task) => {
      if (selectedCommand === "run") activePhase = "deletion";
      else activePhase = "scan";
      if (f.noProgress) return;
      if (progressTty) progressReporter.activity(unit, task);
      else
        process.stderr.write(
          `disk-reclaim: ${safeStderr(`${unit}: ${task}`)}\n`,
        );
    },
    reportProcessFailures: (_summary, details) => {
      for (const detail of details) processDetails.add(detail);
    },
    log: (m) => {
      const message = `reclaim: ${safeStderr(m)}`;
      if (progressTty) progressReporter.message(message);
      else process.stderr.write(`disk-reclaim: ${message}\n`);
    },
  };
  if (selectedCommand === "targets") {
    const rows = await Promise.all(
      targets.map(async (t) => {
        const availability = await t.available(context);
        return {
          name: t.name,
          tier: t.tier,
          ...availability,
          what: t.description?.what ?? "",
          why: availability.skip_reason ?? t.description?.why ?? "",
        };
      }),
    );
    print(
      rows,
      [
        "NAME\tTIER\tAVAILABLE\tWHAT\tWHY",
        ...rows.map(
          (t) => `${t.name}\t${t.tier}\t${t.available}\t${t.what}\t${t.why}`,
        ),
      ].join("\n"),
      f.json,
    );
    return 0;
  }
  const names = [...p._.map(String), ...f.target];
  const tier = f.tier === undefined ? null : Tier.safeParse(f.tier);
  if (tier !== null && !tier.success) return fail(`unknown tier ${f.tier}`);
  const unknown = names.filter((name) => !targets.some((t) => t.name === name));
  if (unknown.length > 0)
    return fail(`unknown target(s): ${unknown.join(", ")}`);
  if (
    selectedCommand === "run" &&
    (f.all || (names.length === 0 && f.tier !== "blind"))
  )
    return fail(
      "run requires named targets or --tier blind; --all is plan-only",
    );
  const picked = targets.filter(
    (t) =>
      (names.length === 0 || names.includes(t.name)) &&
      (tier === null || !tier.success || t.tier === tier.data),
  );
  if (names.some((name) => !picked.some((t) => t.name === name)))
    return fail("named targets do not match --tier");
  const options = {
    ...dependencies,
    context,
    explicit: names,
    yes: f.yes,
    underPressure: f.underPressure,
    stopOnError: f.stopOnError,
    onCompletedDeletion: (path: string) => completedPaths.push(path),
  };
  const restore = () => {
    progressReporter.finish();
  };
  const cancel = (code: 130 | 143) => {
    interruptCount++;
    if (interruptCount > 1) {
      restore();
      process.exit(code);
    }
    cancelledWith = code;
    process.stderr.write(`disk-reclaim: cancelled during ${activePhase}\n`);
    cancellation.abort();
    restore();
  };
  const interrupt = () => {
    cancel(130);
  };
  const terminate = () => {
    cancel(143);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.once("exit", restore);
  if (!f.noProgress) {
    progressReporter.message(
      `[reclaim] plan: scanning ${picked.length} targets…`,
    );
    progressReporter.start();
    progressReporter.update({
      id: "preflight",
      task: "storage/procs",
      entries: 0,
      bytes: 0,
    });
  }
  const wslBefore =
    selectedCommand === "run" ? await wslStorageSnapshot() : null;
  const measuredOptions = { ...options, headroom: await readHeadroom() };
  const result = await (
    selectedCommand === "run"
      ? run(picked, measuredOptions)
      : plan(picked, measuredOptions)
  ).finally(() => {
    restore();
    process.removeListener("exit", restore);
  });
  if (result.error !== null && cancelledWith === undefined)
    process.stderr.write(`reclaim: ${safeStderr(result.error)}\n`);
  if (cancelledWith !== undefined && selectedCommand === "run")
    for (const path of completedPaths)
      process.stderr.write(
        `disk-reclaim: deleted before cancellation: ${safeStderr(path)}\n`,
      );
  if (result.plan !== null) {
    const validated = Plan.safeParse(result.plan);
    if (!validated.success) return fail(validated.error.message);
    if (selectedCommand === "plan") await cachePlanReport(validated.data);
    reportProcessDiagnostics(validated.data, processDetails, f.verbose);
    const records =
      selectedCommand === "plan" && !f.json
        ? await recordsFromPlan(validated.data)
        : [];
    if (cancelledWith !== undefined && selectedCommand === "plan") {
      // An incomplete plan is not a usable plan document.
    } else if (selectedCommand === "plan")
      outputPlan(validated.data, records, f.json ? "json" : "jsonl");
    else outputPlan(validated.data, records, f.json ? "json" : "human");
  }
  if (selectedCommand === "run") {
    const report = wslReturnReport(wslBefore, await wslStorageSnapshot());
    if (report !== null) process.stderr.write(`${report}\n`);
  }
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", terminate);
  return cancelledWith ?? result.exit;
}
/** The command stopped before it could return an exit status. */
class CommandBroke extends TaggedError("CommandBroke")<{
  message: string;
}> {}
if (import.meta.main) {
  const result = await Result.tryPromise({
    try: () => main(),
    catch: (cause) => new CommandBroke({ message: errorMessage(cause) }),
  });
  if (result.isErr())
    process.stderr.write(`reclaim: ${errorMessage(result.error)}\n`);
  process.exitCode = result.isOk() ? result.value : 2;
}
