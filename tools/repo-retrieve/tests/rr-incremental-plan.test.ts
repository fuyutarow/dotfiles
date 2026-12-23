// P1: after a completed build, the plan charges exactly the included files whose content that
// build did not hold; without a usable manifest it charges a full rebuild; the plan output says
// which of the two it used.
// Real `rr index` and `rr index --plan` with ccc's real matcher. The only fake is `ccc index`
// itself, which needs the daemon: it creates the memo store and nothing else.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { cccPython } from "#src/ccc-scope.ts";
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";

const ccc = Bun.which("ccc");
const python = ccc === null ? null : await cccPython(ccc);
const router = join(REPO_ROOT, "tools/repo-retrieve/src/repo-retrieve.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const line = "A line of ordinary prose that fills a chunk.\n";
const chunkOfProse = line.repeat(18).slice(0, 800); // exactly one est_chunk

// 40 one-chunk files against a 20-chunk ceiling: a full rebuild is refused.
const FILES = 40;
const CEILING = 20;
const SETTINGS =
  "include_patterns:\n- '**/*.txt'\nexclude_patterns:\n- '**/.*'\n";
const CEILING_TOML = `[index]\nmax_est_chunks = ${CEILING}\n`;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rr-incr-"));
  roots.push(root);
  const home = join(root, ".home");
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, ".cocoindex_code"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, ".cocoindex_code", "settings.yml"), SETTINGS);
  writeFileSync(join(root, ".cocoindex_code", "rr.toml"), CEILING_TOML);
  for (let i = 0; i < FILES; i++)
    writeFileSync(join(root, "docs", `f${i}.txt`), chunkOfProse);
  writeFileSync(
    join(bin, "ccc"),
    [
      `#!${python}`,
      "import os, sys",
      "if sys.argv[1:] == ['index']:",
      "    os.makedirs('.cocoindex_code/cocoindex.db', exist_ok=True)",
      "    open('.cocoindex_code/cocoindex.db/data.mdb', 'w').write('memo')",
      "    open('.cocoindex_code/target_sqlite.db', 'w').write('chunks')",
      "    if os.environ.get('EDIT_DURING_BUILD'):",
      "        open(os.environ['EDIT_DURING_BUILD'], 'a').write('during the build')",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "ccc"), 0o755);
  const env = {
    HOME: home,
    PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
    XDG_STATE_HOME: join(home, "state"),
    COCOINDEX_CODE_DIR: join(home, ".cocoindex_code"),
    COCOINDEX_CODE_DB_PATH_MAPPING: "",
    REPO_RETRIEVE_AUTO_INDEX: "0",
  };
  return { root, env };
}
type Fixture = ReturnType<typeof fixture>;

async function rr(
  f: Fixture,
  args: string[],
  env: Record<string, string> = {},
) {
  const child = Bun.spawn({
    cmd: [process.execPath, router, "index", ...args],
    cwd: f.root,
    env: { ...process.env, ...f.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

// A completed build of the root as it is now; the ceiling applies to the plans that follow.
async function build(f: Fixture, env: Record<string, string> = {}) {
  const config = join(f.root, ".cocoindex_code", "rr.toml");
  writeFileSync(config, "[index]\n");
  const result = await rr(f, [], env);
  expect(result.stdout).toContain("RESULT: INDEXED");
  writeFileSync(config, CEILING_TOML);
}

const SummarySchema = z.object({
  charge: z.object({
    mode: z.string(),
    reason: z.string(),
    corpus: z.object({ est_chunks: z.number() }),
  }),
  total: z.object({ files: z.number(), est_chunks: z.number() }),
  data_share: z.number(),
  violations: z.array(z.string()),
});
const FileLineSchema = z.object({ path: z.string() });

async function plan(f: Fixture) {
  const { stdout, stderr, code } = await rr(f, ["--plan"]);
  const lines = stdout.split("\n").filter(Boolean);
  const parsed = jsonOf(SummarySchema).safeParse(lines.at(-1) ?? "");
  expect(parsed.success).toBe(true);
  const summary = parsed.success
    ? parsed.data
    : {
        charge: { mode: "", reason: "", corpus: { est_chunks: -1 } },
        total: { files: -1, est_chunks: -1 },
        violations: [],
        data_share: -1,
      };
  const charged = lines.slice(0, -1).flatMap((l) => {
    const file = jsonOf(FileLineSchema).safeParse(l);
    return file.success ? [file.data.path] : [];
  });
  const charge = stderr.split("\n").find((l) => l.startsWith("CHARGE: ")) ?? "";
  return { code, stderr, summary, charge, charged: charged.toSorted() };
}

function expectFullRebuild(
  result: Awaited<ReturnType<typeof plan>>,
  reason: string,
) {
  // Never admitted at an incremental estimate: the whole root is charged and refused.
  expect(result.code).toBe(4);
  expect(result.summary.charge.mode).toBe("full");
  expect(result.summary.charge.reason).toContain(reason);
  expect(result.summary.total.est_chunks).toBe(FILES);
  expect(result.summary.total.est_chunks).toBe(
    result.summary.charge.corpus.est_chunks,
  );
  expect(result.charge).toStartWith("CHARGE: full rebuild (");
}

function expectCharged(
  result: Awaited<ReturnType<typeof plan>>,
  paths: string[],
) {
  expect(result.code).toBe(0);
  expect(result.summary.charge.mode).toBe("incremental");
  expect(result.charged).toStrictEqual(paths);
}

const manifestPath = (f: Fixture) =>
  join(f.root, ".cocoindex_code", "INDEXED_MANIFEST.json");

describe.skipIf(python === null)(
  "rr index --plan charges what ccc re-embeds",
  () => {
    test("an unchanged root is charged nothing", async () => {
      const f = fixture();
      await build(f);
      expectCharged(await plan(f), []);
    });

    test("a file touched without a content change is free", async () => {
      const f = fixture();
      await build(f);
      const later =
        Temporal.Instant.from("2030-01-01T00:00:00Z").epochMilliseconds / 1000;
      utimesSync(join(f.root, "docs", "f0.txt"), later, later);
      expectCharged(await plan(f), []);
    });

    test("edited and new files of a root larger than the budget are the only charge", async () => {
      const f = fixture();
      await build(f);
      appendFileSync(join(f.root, "docs", "f0.txt"), "edit\n");
      // same size, other content
      writeFileSync(
        join(f.root, "docs", "f1.txt"),
        chunkOfProse.replace("A", "B"),
      );
      const later =
        Temporal.Instant.from("2030-01-01T00:00:00Z").epochMilliseconds / 1000;
      utimesSync(join(f.root, "docs", "f1.txt"), later, later);
      writeFileSync(join(f.root, "docs", "new.txt"), chunkOfProse);
      const result = await plan(f);
      expectCharged(result, ["docs/f0.txt", "docs/f1.txt", "docs/new.txt"]);
      expect(result.summary.charge.corpus.est_chunks).toBeGreaterThan(CEILING);
      expect(result.charge).toStartWith(
        "CHARGE: incremental (3 of 41 included files",
      );
    });

    test("a renamed file is charged under its new path", async () => {
      const f = fixture();
      await build(f);
      renameSync(
        join(f.root, "docs", "f0.txt"),
        join(f.root, "docs", "moved.txt"),
      );
      expectCharged(await plan(f), ["docs/moved.txt"]);
    });

    test("a widened include rule charges only the added files", async () => {
      const f = fixture();
      writeFileSync(join(f.root, "docs", "late.md"), chunkOfProse);
      await build(f);
      writeFileSync(
        join(f.root, ".cocoindex_code", "settings.yml"),
        SETTINGS.replace("exclude_patterns", "- '**/*.md'\nexclude_patterns"),
      );
      expectCharged(await plan(f), ["docs/late.md"]);
    });

    test("an added exclude charges nothing", async () => {
      const f = fixture();
      await build(f);
      appendFileSync(
        join(f.root, ".cocoindex_code", "settings.yml"),
        "- 'docs/f1.txt'\n",
      );
      expectCharged(await plan(f), []);
    });

    test("a file edited during the build is charged next time", async () => {
      const f = fixture();
      await build(f, { EDIT_DURING_BUILD: "docs/f3.txt" });
      expectCharged(await plan(f), ["docs/f3.txt"]);
    });

    test("a file edited when the build ran and reverted since is charged", async () => {
      const f = fixture();
      appendFileSync(join(f.root, "docs", "f2.txt"), "at build time\n");
      await build(f);
      writeFileSync(join(f.root, "docs", "f2.txt"), chunkOfProse);
      expectCharged(await plan(f), ["docs/f2.txt"]);
    });

    test("corpus share counts memo hits using extension and stat estimates", async () => {
      const f = fixture();
      writeFileSync(
        join(f.root, ".cocoindex_code", "settings.yml"),
        SETTINGS.replace("exclude_patterns", "- '**/*.json'\nexclude_patterns"),
      );
      writeFileSync(
        join(f.root, "docs", "memo.json"),
        "1234567890,".repeat(300),
      );
      await build(f);
      appendFileSync(join(f.root, "docs", "f1.txt"), "changed\n");
      const result = await plan(f);
      expect(result.code).toBe(0);
      expect(result.summary.data_share).toBe(5 / 46);
    });

    test("a first index (no manifest) is a full rebuild", async () => {
      const f = fixture();
      expectFullRebuild(await plan(f), "first index");
    });

    test("an unreadable manifest is a full rebuild", async () => {
      const f = fixture();
      await build(f);
      writeFileSync(manifestPath(f), "{not json");
      expectFullRebuild(await plan(f), "unreadable");
    });

    test("another ccc version is a full rebuild", async () => {
      const f = fixture();
      await build(f);
      const manifest = readFileSync(manifestPath(f), "utf8");
      writeFileSync(
        manifestPath(f),
        manifest.replace(/"ccc":"[^"]+"/u, '"ccc":"0.0.0-other"'),
      );
      expectFullRebuild(await plan(f), "logic fingerprint may differ");
    });

    test.each(["project", "global"])(
      "a changed embedder in the %s settings is a full rebuild",
      async (scope) => {
        const f = fixture();
        await build(f);
        const path =
          scope === "project"
            ? join(f.root, ".cocoindex_code", "settings.yml")
            : join(f.env.COCOINDEX_CODE_DIR, "global_settings.yml");
        mkdirSync(f.env.COCOINDEX_CODE_DIR, { recursive: true });
        appendFileSync(path, "embedding:\n  model: another\n");
        expectFullRebuild(await plan(f), "embedder settings changed");
      },
    );

    test("a missing memo store is a full rebuild", async () => {
      const f = fixture();
      await build(f);
      rmSync(join(f.root, ".cocoindex_code", "cocoindex.db"), {
        recursive: true,
      });
      expectFullRebuild(await plan(f), "memo store");
    });
  },
);
