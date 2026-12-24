import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { gitHead } from "#src/git-head.ts";

const prefix = "AUTO_REINDEX_RECEIPT-";
// Declared once: how many of the newest auto-reindex receipts a DB directory keeps.
export const AUTO_REINDEX_RECEIPT_RETENTION = 20;
export const ReceiptSchema = z.object({
  startedAt: z.string(),
  pid: z.number(),
  requestedHead: z.string().nullable(),
  endedAt: z.string(),
  exitCode: z.number(),
  stderrTail: z.string(),
  // The admission refusal line, read from the whole stream: stderrTail keeps only its last 16 KB,
  // which cut the refusal off in practice. Absent on receipts written before this field existed.
  refusal: z.string().optional(),
});

function isReceiptName(name: string) {
  return name.startsWith(prefix) && name.endsWith(".json");
}

// Newest first, by the same order as the status query. Unparseable receipt-named
// files rank oldest so they are pruned before any valid receipt.
async function rankedReceiptFiles(directory: string) {
  const names = (await readdir(directory).catch(() => [])).filter((name) =>
    isReceiptName(name),
  );
  const ranked = await Promise.all(
    names.map(async (name) => {
      const raw = await readFile(join(directory, name), "utf8").catch(() => "");
      const parsed = jsonOf(ReceiptSchema).safeParse(raw);
      return { name, receipt: parsed.success ? parsed.data : null };
    }),
  );
  return ranked.toSorted((a, b) => {
    if (a.receipt === null || b.receipt === null)
      return Number(b.receipt !== null) - Number(a.receipt !== null);
    const order = b.receipt.endedAt.localeCompare(a.receipt.endedAt);
    return order === 0 ? b.receipt.pid - a.receipt.pid : order;
  });
}

// Keeps the newest `retention` receipt files. Non-receipt files are never listed,
// so they are never removed.
export async function retainAutoReindexReceipts(
  directory: string,
  retention: number = AUTO_REINDEX_RECEIPT_RETENTION,
) {
  const ranked = await rankedReceiptFiles(directory);
  for (const { name } of ranked.slice(Math.max(0, retention)))
    await rm(join(directory, name), { force: true });
}

export async function latestAutoReindexReceipt(directory: string) {
  const names = await readdir(directory).catch(() => []);
  const receipts = await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
      .map(async (name) => {
        const raw = await readFile(join(directory, name), "utf8").catch(
          () => "",
        );
        const parsed = jsonOf(ReceiptSchema).safeParse(raw);
        return parsed.success ? parsed.data : null;
      }),
  );
  return receipts
    .filter((receipt) => receipt !== null)
    .toSorted((a, b) => {
      const order = b.endedAt.localeCompare(a.endedAt);
      return order === 0 ? b.pid - a.pid : order;
    })[0];
}

/** Longest refusal line a search diagnostic quotes from a failed receipt. */
const FAILURE_LINE_CHARS = 600;

const REFUSAL_LINE =
  /PLAN REFUSED|REFUSED|FATAL|ERROR|aggregate (?:candidate|data) bytes|est_chunks \d+ >/u;

/** The part of a stderr line from its admission refusal onward, or undefined when it has none. */
export function refusalIn(line: string): string | undefined {
  const at = line.search(REFUSAL_LINE);
  return at === -1 ? undefined : line.slice(at);
}

/** The refusal a receipt carries: the one the supervisor read, else the one left in its tail. */
function refusalOf(
  receipt: z.output<typeof ReceiptSchema>,
): string | undefined {
  return (
    receipt.refusal ??
    receipt.stderrTail
      .split("\n")
      .map((line) => refusalIn(line.trim()))
      .find((line) => line !== undefined)
  );
}

function failedAt(
  receipt: z.output<typeof ReceiptSchema>,
  head: string | null,
): boolean {
  return (
    receipt.exitCode !== 0 && head !== null && receipt.requestedHead === head
  );
}

/**
 * The admission refusal of the newest auto reindex at `head`, or undefined when that reindex did
 * not refuse there. A refusal is the plan rejecting the candidates before `ccc index` writes
 * anything, so the index it left is still whole.
 */
export function receiptRefusal(
  receipt: z.output<typeof ReceiptSchema> | undefined,
  head: string | null,
): string | undefined {
  if (receipt === undefined || !failedAt(receipt, head)) return undefined;
  return refusalOf(receipt);
}

/**
 * Why the newest auto reindex at `head` failed, as one line, or undefined when it did not fail
 * there. The admission refusal (PLAN REFUSED, …) is the reason; the last stderr line is only the
 * fallback for a failure that refused nothing.
 */
export function receiptFailure(
  receipt: z.output<typeof ReceiptSchema> | undefined,
  head: string | null,
): string | undefined {
  if (receipt === undefined || !failedAt(receipt, head)) return undefined;
  const lines = receipt.stderrTail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const reason = refusalOf(receipt) ?? lines.at(-1) ?? "no stderr";
  return `exit ${receipt.exitCode}: ${reason.slice(0, FAILURE_LINE_CHARS)}`;
}

// This detached supervisor owns its receipt; the query never waits for it.
export async function superviseAutoReindex(
  directory: string,
  command: string[],
) {
  const startedAt = Temporal.Now.instant().toString();
  const head = await gitHead(process.cwd());
  let stderrTail = head.isErr() ? `${head.error.message}\n` : "";
  const captured: { refusal?: string | undefined } = {};
  const exitCode = await Promise.try(async () => {
    // bounded: the index command enforces its own progress and admission limits.
    const child = Bun.spawn(command, {
      cwd: process.cwd(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const drain = (async () => {
      const decoder = new TextDecoder();
      let pending = "";
      const feed = (text: string) => {
        stderrTail = (stderrTail + text).slice(-16_384);
        const lines = (pending + text).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) captured.refusal ??= refusalIn(line);
      };
      for await (const chunk of child.stderr)
        feed(decoder.decode(chunk, { stream: true }));
      feed(decoder.decode());
      captured.refusal ??= refusalIn(pending);
    })();
    const [code] = await Promise.all([child.exited, drain]);
    return code;
  }).catch((error: unknown) => {
    stderrTail = (stderrTail + String(error)).slice(-16_384);
    return 1;
  });
  const receipt = {
    startedAt,
    pid: process.pid,
    requestedHead: head.isOk() ? head.value : null,
    endedAt: Temporal.Now.instant().toString(),
    exitCode,
    stderrTail,
    refusal: captured.refusal,
  };
  const path = join(directory, `${prefix}${crypto.randomUUID()}.json`);
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(receipt)}\n`);
  await rename(temporary, path);
  await retainAutoReindexReceipts(directory);
  return exitCode;
}

if (import.meta.main) {
  const directory = process.env["REPO_RETRIEVE_AUTO_RECEIPT_DIR"];
  if (directory === undefined) {
    process.stderr.write("missing DB directory\n");
    process.exitCode = 1;
  } else {
    process.exitCode = await superviseAutoReindex(directory, [
      process.execPath,
      fileURLToPath(new URL("./repo-retrieve.ts", import.meta.url)),
      "index",
      "--detach",
    ]);
  }
}
