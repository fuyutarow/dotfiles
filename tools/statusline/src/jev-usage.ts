import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";
import {
  missing,
  stale,
  toolFailed,
  unparsable,
  type ReadError,
} from "#src/errors.ts";
import { execAsyncWithin } from "#src/bounded.ts";
import { jsonOf, z } from "#src/zod.ts";

class TimestampRefused extends TaggedError("TimestampRefused")<{
  message: string;
}> {}
const timestampRefused = (cause: unknown) =>
  new TimestampRefused({ message: errorMessage(cause) });

const USAGE = z.object({
  schema: z.literal(1),
  usage: z.literal("jev"),
  window: z.literal("7d"),
  interval: z.literal("[from,to)"),
  to: z.string(),
  captured_at: z.string(),
  estimated_cost_usd: z.number().nonnegative().nullable(),
  known_tokens_at_effective_price_usd: z.number().nonnegative().nullable(),
  completeness: z.string(),
});
const AGE_MS_MAX = 300_000;
/**
 * The real command took 2.8–7 s on a 1,963-record journal and grows with it. This runs only in
 * the background sampler (systemd TimeoutStartSec=30s); the renderer reads the cached sample.
 */
const READ_BUDGET_MS = 15_000;

export type JevUsage = {
  costUsd: number | undefined;
  /** The value is agx's known-token subtotal, a lower bound: unknown runs are not priced. */
  partial?: boolean | undefined;
  /** When agx captured the sample, so a cached value can show its age. */
  capturedMs?: number | undefined;
};

/** Sampler-only projection of released C6; no private state or local pricing. */
export async function readJevUsage(
  nowMs?: number,
  env: NodeJS.ProcessEnv = process.env,
  budgetMs = READ_BUDGET_MS,
): Promise<Result<JevUsage | undefined, ReadError>> {
  const executable = Bun.which("mise", { PATH: env["PATH"] ?? "" });
  if (executable === null)
    return Result.err(
      missing("mise", "Jev usage unavailable: no mise on PATH"),
    );
  const result = await execAsyncWithin(
    "Jev usage",
    executable,
    [
      "-C",
      REPO_ROOT,
      "exec",
      "--",
      "agx",
      "worker",
      "stats",
      "--usage",
      "jev",
      "--window",
      "7d",
    ],
    budgetMs,
    env,
  );
  if (result.isErr()) return Result.err(toolFailed("agx", result.error.why));
  if (result.value.length > 64 * 1024)
    return Result.err(toolFailed("agx", "Jev usage output exceeds 64 KiB"));
  const parsed = jsonOf(USAGE).safeParse(result.value);
  if (!parsed.success)
    return Result.err(
      unparsable("Jev usage", "Jev usage returned invalid schema-1 JSON"),
    );
  const usage = parsed.data;
  const times = Result.try({
    try: () => ({
      to: Temporal.Instant.from(usage.to).epochMilliseconds,
      captured: Temporal.Instant.from(usage.captured_at).epochMilliseconds,
    }),
    catch: timestampRefused,
  });
  if (times.isErr())
    return Result.err(
      unparsable("Jev usage", "Jev usage has invalid observation time"),
    );
  const latest = nowMs ?? Temporal.Now.instant().epochMilliseconds;
  if (
    times.value.to > times.value.captured ||
    times.value.captured > latest ||
    latest - times.value.to > AGE_MS_MAX ||
    latest - times.value.captured > AGE_MS_MAX
  )
    return Result.err(
      stale("Jev usage", "Jev usage observation stale or in the future"),
    );
  if (usage.estimated_cost_usd !== null)
    return Result.ok({
      costUsd: usage.estimated_cost_usd,
      partial: false,
      capturedMs: times.value.captured,
    });
  // agx leaves the estimate null while any run in the window has no usage; its known
  // subtotal is the only spend it vouches for, so show that as a lower bound.
  if (usage.known_tokens_at_effective_price_usd !== null)
    return Result.ok({
      costUsd: usage.known_tokens_at_effective_price_usd,
      partial: true,
      capturedMs: times.value.captured,
    });
  return Result.err(
    missing(
      "Jev usage",
      `Jev usage has no priced usage in the window (completeness ${usage.completeness})`,
    ),
  );
}
