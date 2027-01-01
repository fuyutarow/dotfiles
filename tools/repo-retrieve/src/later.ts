// What was published after the index was built, ranked by the words of the question. It needs no GPU and no checkout: the files are read
// out of git at the published revision. A thing said in quite other words is not found here, so this proves no absence.
import { run, type ProgramFailure } from "@dotfiles/shared/src/program.ts";
import { Result } from "@dotfiles/shared/src/result.ts";

export type Later = {
  file_path: string;
  start_line: number;
  content: string;
  score: number;
};
type Block = Omit<Later, "score">;

const BLOCK_CHARS = 1000;
/** Of the weight of the question's words, the part that a block must hold; below it the words met by chance. */
const MATCHED_MIN = 0.35;
/** The usual constants of BM25: how soon a repeated word stops counting, and how much a long block is held back. */
const SATURATION = 1.2;
const LENGTH_WEIGHT = 0.75;

/** Words of the question: Latin ones whole, Japanese as pairs of characters, without pairs of hiragana, which are grammar. */
export function termsOf(question: string): string[] {
  const runs =
    question
      .toLowerCase()
      .match(
        /[\p{Script=Latin}\p{Script=Greek}\p{N}_]{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]{2,}/gu,
      ) ?? [];
  const terms = runs.flatMap((part) =>
    /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(part)
      ? Array.from({ length: part.length - 1 }, (_, n) => part.slice(n, n + 2))
      : [part],
  );
  return [...new Set(terms)].filter(
    (term) => !/^\p{Script=Hiragana}+$/u.test(term),
  );
}

/** Paragraphs of about BLOCK_CHARS, a new one at each heading; for jsonl each line, which is one record. */
function blocksOf(path: string, text: string): Block[] {
  const blocks: Block[] = [];
  const records = path.endsWith(".jsonl");
  let held: string[] = [];
  let size = 0;
  const close = (next: number): void => {
    const content = held.join("\n");
    if (content.trim() !== "")
      blocks.push({
        file_path: path,
        start_line: next - held.length + 1,
        content,
      });
    held = [];
    size = 0;
  };
  const lines = text.split("\n");
  for (const [n, line] of lines.entries()) {
    if (records || size >= BLOCK_CHARS || /^#{1,6} /u.test(line)) close(n);
    held.push(line);
    size += line.length;
  }
  close(lines.length);
  return blocks;
}

function countOf(text: string, term: string): number {
  let count = 0;
  for (let at = text.indexOf(term); at !== -1; count += 1)
    at = text.indexOf(term, at + term.length);
  return count;
}

/** The best block of each file, the best first. */
export function rank(blocks: Block[], question: string): Later[] {
  const terms = termsOf(question);
  const counted = blocks.map((block) => {
    const text = block.content.toLowerCase();
    return { block, counts: terms.map((term) => countOf(text, term)) };
  });
  const mean =
    blocks.reduce((sum, { content }) => sum + content.length, 0) /
    Math.max(1, blocks.length);
  const weights = terms.map((_, n) => {
    const having = counted.filter(({ counts }) => (counts[n] ?? 0) > 0).length;
    return Math.log(1 + (blocks.length - having + 0.5) / (having + 0.5));
  });
  const whole = weights.reduce((sum, weight) => sum + weight, 0);
  const scored = counted.flatMap(({ block, counts }): Later[] => {
    const held =
      SATURATION *
      (1 - LENGTH_WEIGHT + (LENGTH_WEIGHT * block.content.length) / mean);
    const matched = weights.filter((_, n) => (counts[n] ?? 0) > 0);
    const share = matched.reduce((sum, weight) => sum + weight, 0) / whole;
    // Without a word in the question the share is no number, and nothing fits.
    if (!(share >= MATCHED_MIN)) return [];
    const score = weights.reduce((sum, weight, n) => {
      const count = counts[n] ?? 0;
      return sum + (weight * count * (SATURATION + 1)) / (count + held);
    }, 0);
    return [{ ...block, score }];
  });
  const sorted = scored.toSorted((a, b) => b.score - a.score);
  const seen = new Set<string>();
  return sorted.filter(({ file_path }) => {
    const isFirst = !seen.has(file_path);
    seen.add(file_path);
    return isFirst;
  });
}

const MARK = "\u0001rr-file\u0001";

/** The tree without files, as `from`: then every file of `to` counts. */
export const NOTHING = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The blocks of the files that `to` has and `from` had not, or had otherwise. */
export async function blocksSince(
  project: string,
  from: string,
  to: string,
  wanted: (path: string) => boolean,
): Promise<Result<Block[], ProgramFailure>> {
  const git = (args: string[], stdin?: string) =>
    run(["git", "--no-optional-locks", "-C", project, ...args], {
      timeoutMs: 30_000,
      ...(stdin === undefined ? {} : { stdin }),
    });
  const changed = await git([
    "diff",
    "--name-only",
    "--diff-filter=d",
    "--no-renames",
    "-z",
    from,
    to,
  ]);
  if (changed.isErr()) return Result.err(changed.error);
  const paths = changed.value.stdout
    .split("\0")
    .filter((path) => path !== "" && wanted(path));
  if (paths.length === 0) return Result.ok([]);
  const read = await git(
    ["cat-file", `--batch=${MARK}%(rest)`],
    paths.map((path) => `${to}:${path} ${path}\n`).join(""),
  );
  return read.map(({ stdout }) =>
    stdout
      .split(MARK)
      .slice(1)
      .flatMap((part) => {
        const end = part.indexOf("\n");
        const text = part.slice(end + 1);
        // A file that is no text has such a character.
        return text.includes("\0") ? [] : blocksOf(part.slice(0, end), text);
      }),
  );
}
