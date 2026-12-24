// PreToolUse gate — the Agent, Task and Workflow tools dispatch nothing; every worker starts
// through `agx worker run <ticket>` or `agx-worker run <ticket>`. matcher: Agent|Task|Workflow (settings.json: run.sh --fail-closed)
//
// THE ROSTER (read through agx worker roster --json) is the one
// home of what may be dispatched, and agx is the one entry point: Jev picks a row from the
// brief, codex rows run `codex exec` and claude rows run `claude -p`, both through the released
// agx-worker (claude runs are bounded by the roster's [claude_run]). Every run is logged, shown on the statusline
// Run: row and gradable — none of which an Agent or Workflow call would be.
//
// History: until 2026-10-06 a claude row ran as the Agent tool (`subagent_type: "<id>"`) and the
// roster switched rows on and off with `enabled`. Owner 2026-10-06: Jev routes everything with no
// on/off switch — so this hook no longer judges subagent types: it
// denies the tools and points at the entry point, with the table.
//
// FAIL CLOSED: an unreadable roster or any hook error denies; run.sh also denies when bun is
// missing.

import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { AgxRosterChoiceSchema } from "@dotfiles/hooks/agx-roster.ts";
import { strAt } from "@dotfiles/hooks/narrow.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import { decidePre, readStdinJson } from "#hooks/lib.ts";

const ROSTER_CLI = [
  "mise",
  "-C",
  REPO_ROOT,
  "exec",
  "--",
  "agx",
  "worker",
  "roster",
  "--json",
];
const ROSTER_TIMEOUT_MS = 4000;
const ENTRY = "`agx worker run <ticket>` or `agx-worker run <ticket>`";

// Validate presentation fields only; strict roster policy belongs to the CLI.
// zod is the committed hook bundle, so this adds no install-time dependency.
const RosterJson = jsonOf(
  z.object({
    choice: z.array(AgxRosterChoiceSchema),
  }),
);
const num = (value: number | undefined): string =>
  value === undefined ? "–" : `${value}`;
const price = (value: number | undefined): string => {
  if (value === undefined) return "—";
  return `$${value.toFixed(value < 1 ? 2 : 0)}`;
};
const blended = (
  row: z.output<typeof AgxRosterChoiceSchema>,
): number | undefined =>
  row.price_in === undefined || row.price_out === undefined
    ? undefined
    : row.price_in + row.price_out;

/** The roster command gave no table, so dispatch guidance cannot be verified. */
class RosterUnread extends TaggedError("RosterUnread")<{ message: string }> {}

async function main(): Promise<void> {
  const payload = readStdinJson();
  const tool = strAt(payload, "tool_name") ?? "";
  if (tool !== "Agent" && tool !== "Task" && tool !== "Workflow") return;

  // The dotfiles pin owns the CLI version regardless of the caller's working directory.
  const command = ROSTER_CLI;
  const timeout = AbortSignal.timeout(ROSTER_TIMEOUT_MS);
  const loaded = await (async (): Promise<Result<string, RosterUnread>> => {
    const spawned = await Result.tryPromise({
      try: async () => {
        const child = Bun.spawn(command, {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          signal: timeout,
          killSignal: "SIGKILL",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, code, signal: child.signalCode };
      },
      catch: (cause) => new RosterUnread({ message: errorMessage(cause) }),
    });
    if (spawned.isErr()) return Result.err(spawned.error);
    const unread = (message: string) =>
      Result.err(new RosterUnread({ message }));
    const child = spawned.value;
    if (timeout.aborted)
      return unread(`ETIMEDOUT after ${ROSTER_TIMEOUT_MS} ms`);
    if (child.signal !== null) return unread(`terminated by ${child.signal}`);
    if (child.code !== 0)
      return unread(`exit ${child.code}: ${child.stderr.trim()}`);
    const parsed = RosterJson.safeParse(child.stdout);
    if (!parsed.success)
      return unread(`invalid roster JSON: ${parsed.error.message}`);
    const roster = parsed.data;
    const rows = roster.choice;
    const prices = rows.flatMap((row) => blended(row) ?? []);
    const cheapest = Math.min(...prices);
    const table = rows.map((row) => {
      const own = blended(row);
      const cost =
        own === undefined || prices.length === 0
          ? "—"
          : `${Math.round((own / cheapest) * 10) / 10}x`;
      return `| \`${row.id}\` | ${row.route} | ${num(row.aa_index)} | ${num(row.tb4)}${row.tb4_source === undefined ? "" : ` ([AA](${row.tb4_source}))`} | ${num(row.scicode)}${row.scicode_source === undefined ? "" : ` ([AA](${row.scicode_source}))`} | ${price(row.price_in)}/${price(row.price_cached_in)}/${price(row.price_out)} | ${cost} | ${row.use_for ?? "–"} |`;
    });
    return Result.ok(
      [
        "| id | route | AA | TB4 | SciCode | $in/cache/out | cost | use for |",
        "| --- | --- | --: | --: | --: | --- | --: | --- |",
        ...table,
      ].join("\n"),
    );
  })();
  if (loaded.isErr() && !timeout.aborted) {
    // FATAL: the roster could not be read, so dispatch guidance cannot be verified; fail closed.
    decidePre(
      "deny",
      `dispatch-contract: cannot read roster with ${command.join(" ")} (${loaded.error.message}) — fix it, then re-invoke.`,
    );
    return;
  }

  // SINGLE-AXIS: one question (is this the entry point?) — the tool is never it, whatever its input.
  decidePre(
    "deny",
    `dispatch-contract: the ${tool} tool dispatches nothing — every worker starts with ${ENTRY}. ` +
      "Dispatch with `agx worker dispatch <ticket>` or `agx-worker dispatch <ticket>`. " +
      "For durable runs use `systemd-run --user --unit=agt_<slug> --collect -- agx worker dispatch …`; " +
      "continue with `agx worker run <ticket> --continue <run>` or `agx-worker run <ticket> --continue <run>`.\n" +
      (loaded.isOk()
        ? `Roster (agx worker roster --json):\n${loaded.value}`
        : "Roster unavailable (agx worker roster --json timed out)."),
  );
}

class CallUnjudged extends TaggedError("CallUnjudged")<{
  message: string;
}> {}

const r = await Result.tryPromise({
  try: main,
  catch: (cause) => new CallUnjudged({ message: errorMessage(cause) }),
});
if (r.isErr()) {
  // FATAL: the hook itself failed, so no axis could be evaluated; fail closed.
  decidePre(
    "deny",
    `dispatch-contract: hook error while verifying (${r.error.message}) — failing closed. ` +
      `Fix ~/.claude/hooks/enforce-dispatch-contract.ts.`,
  );
}
process.exitCode = 0;
