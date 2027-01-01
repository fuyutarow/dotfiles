// tex-oracle boxes / words over pdf-oxide — the PDF oracles' verdicts. pdf-oxide replaced poppler's
// pdftotext here (owner choice 2026-12-04); poppler is no longer installed, so the old verdicts
// cannot be rerun and these cases pin the new ones. Run: bun test agents/skills/compiling-latex/tests
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const oracle = fileURLToPath(import.meta.resolve("#scripts/tex-oracle.ts"));
const scratch = await mkdtemp(join(tmpdir(), "tex-oracle-pdf-"));

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const absent = Bun.which("pdf-oxide") === null;
// pdf-oxide is an on-demand formula (`mise run tool:get pdf-oxide`).
const pdfTest = test.skipIf(absent);

const BASE =
  "# Title\n\nHello world of ﬁnite automata.\n\nSecond paragraph here.\n";

async function pdf(name: string, markdown: string): Promise<string> {
  const source = join(scratch, `${name}.md`);
  const out = join(scratch, `${name}.pdf`);
  if (absent) return out;
  await writeFile(source, markdown);
  const made = Bun.spawnSync([
    "pdf-oxide",
    "create",
    "--from",
    "markdown",
    source,
    "-o",
    out,
  ]);
  expect(made.exitCode).toBe(0);
  return out;
}

async function run(...args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["bun", oracle, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: out + err };
}

const base = await pdf("base", BASE);
const same = await pdf("same", BASE);
const changed = await pdf(
  "changed",
  BASE.replace("paragraph here", "paragraph there"),
);
const moved = await pdf(
  "moved",
  BASE.replace("# Title\n\n", "# Title\n\nA new opening line.\n\n"),
);

pdfTest(
  "boxes: the same source gives identical word boxes [needs pdf-oxide]",
  async () => {
    expect(await run("boxes", base, same)).toMatchObject({ code: 0 });
    expect((await run("boxes", base, same)).out).toContain("BOXES IDENTICAL");
  },
);

pdfTest(
  "boxes: a changed word or a moved line differs [needs pdf-oxide]",
  async () => {
    for (const other of [changed, moved]) {
      const result = await run("boxes", base, other);
      expect(result.code).toBe(1);
      expect(result.out).toContain("BOXES DIFFER");
    }
  },
);

pdfTest(
  "words: ligatures fold to letters, and only real word changes count [needs pdf-oxide]",
  async () => {
    const sameWords = await run("words", base, same);
    expect(sameWords.code).toBe(0);
    expect(sameWords.out).toContain("only in A: -");
    const diff = await run("words", base, changed);
    expect(diff.code).toBe(1);
    expect(diff.out).toContain("only in A: here×1");
    expect(diff.out).toContain("only in B: there×1");
    // A moved layout with the same words plus one new line names only the new words.
    const added = await run("words", base, moved);
    expect(added.out).toContain("only in A: -");
    expect(added.out).toContain("only in B: new×1 opening×1 line×1");
  },
);
