// A read-only admission gate. The Python bridge owns enumeration; all policy is here.
import type { RrFailure } from "#src/failures.ts";
import { join, posix } from "node:path";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { z, jsonOf } from "@dotfiles/shared/src/zod.ts";
import { cccPython } from "#src/ccc-scope.ts";

export class IndexPlanRefused extends TaggedError("IndexPlanRefused")<{
  message: string;
  cause?: unknown;
}> {}

// Per-file backstops complement ceil(chars / 800): binary files have zero chunks,
// and a large dump must not disappear into a source-heavy data-share denominator.
const CONTENT_LIMITS = {
  max_file_bytes: 1_048_576,
  max_data_file_bytes: 65_536,
};

// Defaults that every root gets. A root raises one only by stating
// `over_ceiling_reason` in its rr.toml `[index]`; lowering needs no reason.
const SHARED_CEILING = {
  max_est_chunks: 50_000,
  max_data_share: 0.2,
  max_total_bytes: 50_000 * 800,
};
const BudgetSchema = z
  .object({
    max_est_chunks: z
      .number()
      .int()
      .positive()
      .default(SHARED_CEILING.max_est_chunks),
    max_data_share: z.number().min(0).default(SHARED_CEILING.max_data_share),
    // Aggregate candidate bytes. Absent: max_est_chunks × 800 (the chunk estimate's own bound).
    max_total_bytes: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
    over_ceiling_reason: z.string().trim().min(1).optional(),
    file_byte_allowances: z
      .record(
        z.string().refine(
          (path) =>
            path.length > 0 &&
            path === path.trim() &&
            path === path.normalize("NFC") &&
            !["\\", ":", "*", "?", "[", "]", "{", "}"].some((char) =>
              path.includes(char),
            ) &&
            !Array.from(path).some((char) => {
              const code = char.codePointAt(0) ?? 0;
              return code < 32 || code === 127;
            }) &&
            !path.startsWith("~") &&
            path
              .split("/")
              .every((part) => part !== "" && part !== "." && part !== ".."),
          "expected an exact canonical repository-relative file path",
        ),
        z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      )
      .optional(),
  })
  .strict();
const FileSchema = z.object({
  path: z.string(),
  bytes: z.number().nonnegative(),
  est_chunks: z.number().int().nonnegative(),
  kind: z.enum(["data", "text"]),
  blob: z.boolean().optional(),
  // false: an incremental plan found this file unchanged, so ccc reuses its memo entry.
  billed: z.boolean().optional(),
});
// What the next plan compares a file with: recorded in the manifest of the build that embeds it.
export const ListedFileSchema = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  mtime_ms: z.number().int(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type ListedFile = z.infer<typeof ListedFileSchema>;
const ListedLineSchema = z.object({
  path: z.string(),
  listed: ListedFileSchema.omit({ path: true }),
});
// The walk's listing, taken before the build starts, under the installed ccc.
export type Walk = { ccc: string | null; files: ListedFile[] };
// Trailer of ccc_plan.py: the ccc it ran under and whether it billed only changed content.
const EnumerationSchema = z.object({
  type: z.literal("enumeration"),
  ccc: z.string(),
  incremental: z.boolean(),
});
export type PlanFile = z.infer<typeof FileSchema>;
// What `rr index` will make ccc embed. ccc memoizes process_file per file (cocoindex memo):
// a file whose path, content and the logic/embedder fingerprints are unchanged is reused, so a
// root with a manifest of its last build is charged for its changed files only. Anything
// that cannot be ruled out as a memo miss for every file is charged as a full rebuild.
export type IncrementalBasis =
  | { mode: "full"; reason: string }
  | {
      mode: "incremental";
      since: string;
      recordedCcc: string;
      previous: readonly ListedFile[];
    };
export type Charge = {
  mode: "incremental" | "full";
  reason: string;
  corpus: { files: number; est_chunks: number };
};
export type Budget = z.infer<typeof BudgetSchema>;
const aggregateByteLimits = (budget: Budget) => {
  const max_total_bytes = budget.max_total_bytes ?? budget.max_est_chunks * 800;
  return {
    max_total_bytes,
    max_data_bytes: max_total_bytes * budget.max_data_share,
  };
};
type Totals = {
  files: number;
  bytes: number;
  est_chunks: number;
  share: number;
};
export type IndexPlan = {
  files: PlanFile[];
  charge: Charge;
  budget: Budget;
  total: Totals;
  data_share: number;
  violations: string[];
  /** Admitted with a note: they do not refuse the plan. */
  warnings: string[];
  directories: (Totals & { directory: string })[];
  extensions: (Totals & { extension: string })[];
  contributors: (Totals & {
    directory: string;
    extension: string;
    kind: PlanFile["kind"];
    pattern: string;
    exclude: string | null;
  })[];
};

const extension = (path: string) =>
  path.toLowerCase().endsWith(".min.js") ? path.slice(-7) : posix.extname(path);
// Leading ! is ccc's exclusion negation operator, not a literal filename.
const escapeGlob = (path: string) => path.replaceAll(/[\\*?[\]{}!]/gu, "\\$&");
const directory = (file: PlanFile) =>
  posix.dirname(file.path).split("/").slice(0, 3).join("/");
const contributorKey = (file: PlanFile) =>
  `${directory(file)}\0${extension(file.path)}\0${file.kind}`;
function chargeReason(
  basis: IncrementalBasis,
  incremental: boolean,
  billed: number,
  included: number,
  installedCcc: string | null,
): string {
  if (basis.mode === "full") return basis.reason;
  if (incremental)
    return `${billed} of ${included} included files changed since ${basis.since}; the rest are memo hits and are not re-embedded`;
  return `ccc ${basis.recordedCcc} built the index, ${installedCcc ?? "unknown"} is installed: process_file's logic fingerprint may differ, which misses every memo entry`;
}

export function summarize(
  allFiles: PlanFile[],
  budget: Budget,
  requested?: IncrementalBasis,
  installedCcc: string | null = null,
): IndexPlan {
  const basis: IncrementalBasis = requested ?? {
    mode: "full",
    reason: "complete enumeration",
  };
  const incremental =
    basis.mode === "incremental" && installedCcc === basis.recordedCcc;
  const files = incremental
    ? allFiles.filter((file) => file.billed !== false)
    : allFiles;
  const charge: Charge = {
    mode: incremental ? "incremental" : "full",
    reason: chargeReason(
      basis,
      incremental,
      files.length,
      allFiles.length,
      installedCcc,
    ),
    corpus: {
      files: allFiles.length,
      est_chunks: allFiles.reduce((sum, file) => sum + file.est_chunks, 0),
    },
  };
  const chunks = files.reduce((sum, file) => sum + file.est_chunks, 0);
  const aggregate = (key: (file: PlanFile) => string) => {
    const groups = new Map<string, Totals>();
    for (const file of files) {
      const name = key(file);
      const item = groups.get(name) ?? {
        files: 0,
        bytes: 0,
        est_chunks: 0,
        share: 0,
      };
      item.files++;
      item.bytes += file.bytes;
      item.est_chunks += file.est_chunks;
      groups.set(name, item);
    }
    return [...groups]
      .map(([name, totals]) => ({
        name,
        files: totals.files,
        bytes: totals.bytes,
        est_chunks: totals.est_chunks,
        share: chunks === 0 ? 0 : totals.est_chunks / chunks,
      }))
      .toSorted((a, b) =>
        b.est_chunks === a.est_chunks
          ? a.name.localeCompare(b.name)
          : b.est_chunks - a.est_chunks,
      );
  };
  // Non-overlapping buckets, capped at three directory levels; root files use '.'.
  const directories = aggregate(directory).map(({ name, ...totals }) => ({
    directory: name,
    files: totals.files,
    bytes: totals.bytes,
    est_chunks: totals.est_chunks,
    share: totals.share,
  }));
  const extensions = aggregate((file) => extension(file.path)).map(
    ({ name, ...totals }) => ({
      extension: name,
      files: totals.files,
      bytes: totals.bytes,
      est_chunks: totals.est_chunks,
      share: totals.share,
    }),
  );
  const groupedFiles = Map.groupBy(files, contributorKey);
  const contributors = aggregate(contributorKey).map(({ name, ...totals }) => {
    const [dir = ".", ext = "", kindName = "text"] = name.split("\0");
    const kind: PlanFile["kind"] = kindName === "data" ? "data" : "text";
    const matchingFiles = groupedFiles.get(name) ?? [];
    // Exact paths ensure a data suggestion can never remove adjacent source or prose.
    const pattern = matchingFiles
      .map((file) => escapeGlob(file.path))
      .join("\n");
    return {
      directory: dir,
      extension: ext,
      kind,
      pattern,
      files: totals.files,
      bytes: totals.bytes,
      est_chunks: totals.est_chunks,
      share: totals.share,
      exclude:
        kind === "data"
          ? matchingFiles
              .map(
                (file) => `- '${escapeGlob(file.path).replaceAll("'", "''")}'`,
              )
              .join("\n")
          : null,
    };
  });
  const data_share =
    charge.corpus.est_chunks === 0
      ? 0
      : allFiles
          .filter((file) => file.kind === "data")
          .reduce((sum, file) => sum + file.est_chunks, 0) /
        charge.corpus.est_chunks;
  const violations = [];
  const warnings: string[] = [];
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const dataBytes = files
    .filter((file) => file.kind === "data")
    .reduce((sum, file) => sum + file.bytes, 0);
  const aggregateLimits = aggregateByteLimits(budget);
  const byteSource =
    budget.max_total_bytes === undefined
      ? "budget.max_est_chunks × 800"
      : "budget.max_total_bytes";
  const inadequate =
    "effective candidate remains included; .gitignore/exclude_patterns or max_file_size in .cocoindex_code/settings.yml must exclude it";
  // The aggregate cause leads: the per-file violations below are additional, and a refusal line
  // quotes its first violation as the reason.
  if (bytes > aggregateLimits.max_total_bytes)
    violations.push(
      `aggregate candidate bytes ${bytes} exceed the ${aggregateLimits.max_total_bytes} limit by ` +
        `${bytes - aggregateLimits.max_total_bytes} (${byteSource}); largest folders: ` +
        `${largestFolders(files)}; the repository owner excludes folders in .cocoindex_code/settings.yml`,
    );
  for (const file of files) {
    const allowance = Object.hasOwn(
      budget.file_byte_allowances ?? {},
      file.path,
    )
      ? budget.file_byte_allowances?.[file.path]
      : undefined;
    if (file.blob === true)
      violations.push(`${file.path}: binary/blob content; ${inadequate}`);
    if (file.bytes > (allowance ?? CONTENT_LIMITS.max_file_bytes))
      violations.push(
        `${file.path}: ${file.bytes} bytes > per-file limit ${allowance ?? CONTENT_LIMITS.max_file_bytes}; ${inadequate}`,
      );
    // One large data file (a JSON schema, a lock file) costs a bounded number of chunks; the
    // aggregate data bytes and data share below refuse a dump. Refusing the whole plan for it
    // left consumer roots unindexed (coralbase, 2026-12-02), so it warns instead.
    else if (
      file.kind === "data" &&
      file.bytes > (allowance ?? CONTENT_LIMITS.max_data_file_bytes)
    )
      warnings.push(
        `${file.path}: dump/data candidate ${file.bytes} bytes > data-file limit ${allowance ?? CONTENT_LIMITS.max_data_file_bytes}; indexed; exclude it in .cocoindex_code/settings.yml if it is not worth retrieving`,
      );
  }
  if (dataBytes > aggregateLimits.max_data_bytes)
    violations.push(
      `aggregate data bytes ${dataBytes} > ${aggregateLimits.max_data_bytes} (${byteSource} × budget.max_data_share); exclusions are inadequate; exclude dump/data candidates`,
    );
  if (chunks > budget.max_est_chunks)
    violations.push(`est_chunks ${chunks} > ${budget.max_est_chunks}`);
  if (data_share > budget.max_data_share)
    violations.push(
      `data share ${(data_share * 100).toFixed(1)}% > ${budget.max_data_share * 100}%`,
    );
  return {
    files,
    charge,
    budget,
    total: {
      files: files.length,
      bytes,
      est_chunks: chunks,
      share: chunks === 0 ? 0 : 1,
    },
    data_share,
    violations,
    warnings,
    directories,
    extensions,
    contributors,
  };
}

/** The three folders holding the most candidate bytes, largest first, with their byte totals. */
function largestFolders(files: readonly { path: string; bytes: number }[]) {
  const totals = new Map<string, number>();
  for (const file of files) {
    const folder = posix.dirname(file.path);
    totals.set(folder, (totals.get(folder) ?? 0) + file.bytes);
  }
  return [...totals]
    .toSorted(([a, x], [b, y]) => (x === y ? a.localeCompare(b) : y - x))
    .slice(0, 3)
    .map(([folder, total]) => `${folder} (${total} bytes)`)
    .join(", ");
}

// Keys an older rr.toml may still carry: build time is not a bound, so they are ignored, not refused.
const RETIRED_INDEX_KEYS = new Set(["max_seconds", "est_chunks_per_second"]);
function withoutRetiredIndexKeys(raw: object) {
  const parsed = z
    .object({ index: z.record(z.string(), z.unknown()) })
    .loose()
    .safeParse(raw);
  if (!parsed.success) return raw;
  return {
    ...parsed.data,
    index: Object.fromEntries(
      Object.entries(parsed.data.index).filter(
        ([key]) => !RETIRED_INDEX_KEYS.has(key),
      ),
    ),
  };
}

export async function computeIndexPlan(
  project: string,
  ccc: string,
  options: { validationTimeoutMs?: number; basis?: IncrementalBasis } = {},
): Promise<Result<IndexPlan & { walk: Walk }, RrFailure>> {
  const result = await Result.tryPromise({
    try: async () => {
      const configFile = Bun.file(join(project, ".cocoindex_code", "rr.toml"));
      const raw = (await configFile.exists())
        ? Bun.TOML.parse(await configFile.text())
        : {};
      const configSchema = z
        .object({ index: BudgetSchema.optional() })
        .strict();
      const config = configSchema.safeParse(withoutRetiredIndexKeys(raw));
      if (!config.success)
        return Result.err(
          new IndexPlanRefused({
            message: `invalid rr.toml: ${config.error.message}`,
          }),
        );
      const defaults = BudgetSchema.safeParse({});
      if (!defaults.success)
        return Result.err(
          new IndexPlanRefused({ message: defaults.error.message }),
        );
      const budget = config.data.index ?? defaults.data;
      const effective = {
        max_est_chunks: budget.max_est_chunks,
        max_data_share: budget.max_data_share,
        max_total_bytes: aggregateByteLimits(budget).max_total_bytes,
      };
      const hasReason = budget.over_ceiling_reason !== undefined;
      for (const key of [
        "max_est_chunks",
        "max_data_share",
        "max_total_bytes",
      ] as const) {
        if (effective[key] > SHARED_CEILING[key] && !hasReason)
          return Result.err(
            new IndexPlanRefused({
              message: `${configFile.name}: ${key} root value ${effective[key]} exceeds the default ${SHARED_CEILING[key]} with no [index] over_ceiling_reason; state why this root needs more, or add excludes to .cocoindex_code/settings.yml and re-plan`,
            }),
          );
      }
      const basis: IncrementalBasis = options.basis ?? {
        mode: "full",
        reason: "no incremental basis supplied",
      };
      const python = await cccPython(ccc);
      if (python === null)
        return Result.err(
          new IndexPlanRefused({
            message:
              "index plan refused: cannot locate ccc's Python interpreter",
          }),
        );
      // The limits document carries the last build's file list, which grows with the root.
      // Linux caps each argv string at MAX_ARG_STRLEN (128 KiB), so it travels on stdin.
      const limits = JSON.stringify({
        ...CONTENT_LIMITS,
        ...aggregateByteLimits(budget),
        file_byte_allowances: budget.file_byte_allowances ?? {},
        ...(basis.mode === "incremental"
          ? { previous: basis.previous, recorded_ccc: basis.recordedCcc }
          : {}),
      });
      const child = Bun.spawn({
        cmd: [
          python,
          join(import.meta.dir, "ccc_plan.py"),
          project,
          "--limits",
          "-",
        ],
        cwd: project,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          RUST_LOG: "error",
          OTEL_SDK_DISABLED: "true",
        },
        stdin: new Response(limits),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0)
        return Result.err(
          new IndexPlanRefused({
            message: `index plan failed (exit ${code}): ${stderr.trim()}`,
          }),
        );
      const enumerated: PlanFile[] = [];
      let installedCcc: string | null = null;
      const listing: ListedFile[] = [];
      for (const line of stdout.split("\n").filter(Boolean)) {
        const trailer = jsonOf(EnumerationSchema).safeParse(line);
        if (trailer.success) {
          installedCcc = trailer.data.ccc;
          continue;
        }
        const file = jsonOf(FileSchema).safeParse(line);
        if (!file.success)
          return Result.err(
            new IndexPlanRefused({
              message: `invalid planner output: ${file.error.message}`,
            }),
          );
        enumerated.push(file.data);
        const listed = jsonOf(ListedLineSchema).safeParse(line);
        if (listed.success)
          listing.push({ path: listed.data.path, ...listed.data.listed });
      }
      const plan = summarize(enumerated, budget, basis, installedCcc);
      const files = plan.files;
      // A directory can itself end in '.json'. Ask ccc whether a proposed glob would
      // prune any ancestor of an included file; extension-scoping alone is insufficient.
      const dataItems = plan.contributors.filter(
        (item) => item.kind === "data",
      );
      const groupedData = Map.groupBy(
        files.filter((file) => file.kind === "data"),
        contributorKey,
      );
      const dataPatterns = dataItems.flatMap((item) =>
        (
          groupedData.get(`${item.directory}\0${item.extension}\0data`) ?? []
        ).map((file) => escapeGlob(file.path)),
      );
      const validationTimeoutMs = options.validationTimeoutMs ?? 120_000;
      const validationSignal = AbortSignal.timeout(validationTimeoutMs);
      const validation = Bun.spawn({
        cmd: [
          python,
          join(import.meta.dir, "ccc_plan.py"),
          project,
          "--validate-excludes",
        ],
        cwd: project,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          RUST_LOG: "error",
          OTEL_SDK_DISABLED: "true",
        },
        stdin: new Response(
          JSON.stringify({
            patterns: dataPatterns,
            paths: files.map((file) => file.path),
          }),
        ),
        stdout: "pipe",
        stderr: "pipe",
        signal: validationSignal,
      });
      const [validationOut, validationErr, validationCode] = await Promise.all([
        new Response(validation.stdout).text(),
        new Response(validation.stderr).text(),
        validation.exited,
      ]);
      const safe = jsonOf(z.array(z.boolean())).safeParse(validationOut);
      if (
        validationSignal.aborted ||
        validationCode !== 0 ||
        !safe.success ||
        safe.data.length !== dataPatterns.length
      ) {
        let reason = `subprocess failed`;
        if (validationSignal.aborted)
          reason = `timed out after ${validationTimeoutMs}ms`;
        else if (validationCode === 0 && !safe.success)
          reason = `invalid validator output: ${safe.error.message.slice(0, 2000)}`;
        else if (validationCode === 0 && safe.success)
          reason = `validator result count mismatch: expected ${dataPatterns.length}, received ${safe.data.length}`;
        return Result.err(
          new IndexPlanRefused({
            message: `cannot validate exclude suggestions: ${reason}; exit ${validationCode}; signal ${validation.signalCode ?? "none"}; stderr=${JSON.stringify(validationErr.slice(0, 2000))}; stdout=${JSON.stringify(validationOut.slice(0, 2000))}`,
          }),
        );
      }
      const safeByPath = new Map(
        dataPatterns.map((pattern, index) => [
          pattern,
          safe.data[index] === true,
        ]),
      );
      for (const item of dataItems) {
        const excludes = (
          groupedData.get(`${item.directory}\0${item.extension}\0data`) ?? []
        )
          .filter((file) => safeByPath.get(escapeGlob(file.path)) === true)
          .map((file) => `- '${escapeGlob(file.path).replaceAll("'", "''")}'`);
        item.exclude = excludes.length === 0 ? null : excludes.join("\n");
      }
      return Result.ok({
        ...plan,
        walk: { ccc: installedCcc, files: listing },
      });
    },
    catch: (cause: unknown) =>
      new IndexPlanRefused({
        message: `index plan refused: ${errorMessage(cause)}`,
      }),
  });
  return result.isOk() ? result.value : Result.err(result.error);
}

export function planReport(plan: IndexPlan): string {
  const excludes = plan.contributors.filter((item) => item.exclude !== null);
  const contributors = plan.contributors
    .slice(0, 10)
    .map(
      (item) =>
        `${item.directory} (${item.extension === "" ? "extensionless" : item.extension}, ${item.kind}): ${item.est_chunks} chunks, ${(item.share * 100).toFixed(1)}%, ${item.files} files\n`,
    )
    .join("");
  const suggestions =
    excludes.length === 0
      ? "Add excludes to .cocoindex_code/settings.yml and re-plan.\n"
      : "Add suitable excludes to .cocoindex_code/settings.yml and re-plan. Suggested data-only excludes:\n" +
        excludes
          .slice(0, 10)
          .map((item) => item.exclude ?? "")
          .join("\n") +
        "\n";
  return (
    `PLAN: ${plan.total.files} files, ${plan.total.bytes} bytes, ${plan.total.est_chunks} est_chunks (ceil(chars / 800)); corpus data ${(plan.data_share * 100).toFixed(1)}%\n` +
    `CHARGE: ${plan.charge.mode === "incremental" ? "incremental" : "full rebuild"} (${plan.charge.reason}); charged ${plan.total.est_chunks} of ${plan.charge.corpus.est_chunks} est_chunks in ${plan.charge.corpus.files} included files\n` +
    "BOUND: est_chunks only; build time is not bounded (ccc builds cannot be cancelled)\n" +
    `BUDGET: ${JSON.stringify(plan.budget)}\n` +
    `CONTENT LIMITS (bytes): ${JSON.stringify({ ...CONTENT_LIMITS, ...aggregateByteLimits(plan.budget) })}; blob content is refused at any size\n` +
    (plan.violations.length === 0
      ? "PLAN: within budget\n"
      : "PLAN REFUSED: " + plan.violations.join("; ") + "\n") +
    (plan.warnings.length === 0
      ? ""
      : "PLAN WARNINGS: " + plan.warnings.join("; ") + "\n") +
    "Top contributors (informational):\n" +
    contributors +
    (plan.violations.length === 0 ? "" : suggestions)
  );
}

export function writePlanJsonl(plan: IndexPlan): void {
  for (const file of plan.files)
    process.stdout.write(`${JSON.stringify(file)}\n`);
  const { files: _files, ...summary } = plan;
  process.stdout.write(
    `${JSON.stringify({ type: "summary", estimator: "ceil(chars / 800)", ...summary })}\n`,
  );
}
