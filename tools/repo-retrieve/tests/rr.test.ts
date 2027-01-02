// What rr promises, at its command line: a real rg and a real git, and a stand-in for ccc that answers what each case needs.
import { uvCccScript } from "#src/ccc-engine.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

// Tests run at the same time, each with its own homes: a test's cleanups run when that test ends.
type Cleanup = () => void | Promise<void>;
const owner = new AsyncLocalStorage<Cleanup[]>();
const unowned: Cleanup[] = [];
function cleanupLater(c: Cleanup): void {
  (owner.getStore() ?? unowned).push(c);
}
async function runCleanups(list: Cleanup[]): Promise<void> {
  for (const c of list.splice(0).toReversed()) await c();
}
afterAll(async () => {
  await runCleanups(unowned);
});
function owned(body: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const mine: Cleanup[] = [];
    await using _cleanups = { [Symbol.asyncDispose]: () => runCleanups(mine) };
    await owner.run(mine, body);
  };
}

const RR = join(REPO_ROOT, "tools/repo-retrieve/src/repo-retrieve.ts");
const DB_ROOT = (
  await Bun.file(join(REPO_ROOT, "config/cocoindex/db-root")).text()
).trim();

async function realProgram(path: string, text: string): Promise<void> {
  await Bun.write(path, text);
  // executable-ok: rr reads the engine's first line to find its interpreter, so it is a file of its own
  await chmod(path, 0o755);
}

type Row = { file_path: string; content: string };
/** A home with one git repository of two files, registered and indexed at its first commit. */
async function repository(
  options: { indexed?: boolean; rows?: Row[]; engineFile?: boolean } = {},
) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "rr-")));
  cleanupLater(() => rm(home, { recursive: true, force: true }));
  const at = join(home, "repo");
  await mkdir(join(at, "src"), { recursive: true });
  await Bun.write(join(at, ".cocoindex_code/settings.yml"), "{}\n");
  await Bun.write(join(at, "src/a.ts"), "export const kept = 1;\n");
  await Bun.write(join(at, "src/b.ts"), "export const moved = 2;\n");
  const git = async (...args: string[]) =>
    (
      await $`git -C ${at} -c user.name=x -c user.email=x@example.test ${args}`.quiet()
    ).stdout
      .toString()
      .trim();
  await git("init", "--quiet");
  await git("add", ".");
  await git("commit", "--quiet", "-m", "first");
  const db = join(home, DB_ROOT, "repo");
  if (options.indexed !== false) {
    await Bun.write(join(db, "target_sqlite.db"), "x");
    await Bun.write(
      join(db, "INDEXED_AT"),
      JSON.stringify({
        head: await git("rev-parse", "HEAD"),
        indexedAt: "2026-12-01T00:00:00Z",
        source: "index",
      }),
    );
  }
  const rows = (
    options.rows ?? [
      { file_path: "src/a.ts", content: "export const kept = 1;" },
    ]
  ).map(({ file_path, content }) => ({
    file_path,
    content,
    language: "typescript",
    start_line: 1,
    end_line: 1,
    score: 0.9,
  }));
  const engine = uvCccScript(home);
  // rr reads the engine's first line to find ccc's interpreter: where that is tested, the engine is a file of its own.
  const program = options.engineFile === true ? realProgram : standIn;
  await program(
    engine,
    `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(home, "calls"))}, args.join(" ") + "\\n");
if (args[0] === "search") {
  const said = ${JSON.stringify(join(home, "said"))};
  if (existsSync(said)) {
    const how = readFileSync(said, "utf8");
    if (how === "failed") process.exit(1);
    if (how === "killed") { process.kill(process.pid, "SIGKILL"); await Bun.sleep(30_000); }
    process.stdout.write(how);
    process.exit(0);
  }
  if (existsSync(${JSON.stringify(join(home, "stuck"))})) await Bun.sleep(30_000);
  if (existsSync(${JSON.stringify(join(home, "leaving"))})) {
    unlinkSync(${JSON.stringify(join(home, "leaving"))});
    process.stdout.write(JSON.stringify({ success: false, message: "Connection to daemon lost during search" }) + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ success: true, results: ${JSON.stringify(rows)} }) + "\\n");
}
if (args[0] === "index") { mkdirSync(${JSON.stringify(db)}, { recursive: true }); writeFileSync(${JSON.stringify(join(db, "target_sqlite.db"))}, "new"); }
if (args[0] === "daemon") process.stdout.write("Projects:\\n  ${at} [idle]\\n  ${home}/.cache/x [idle]\\n  /gone [idle]\\n");
if (args[0] === "grep") process.stdout.write("No matches found.\\n");
`,
  );
  const rr = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, RR, ...args], {
      cwd: at,
      env: {
        ...process.env,
        HOME: home,
        PATH: `${join(home, "bin")}:${process.env["PATH"] ?? ""}`,
        COCOINDEX_CODE_DB_PATH_MAPPING: "",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 50_000,
    });
    const [out, err, exit] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    return { out, err, exit };
  };
  const calls = async () => {
    const file = Bun.file(join(home, "calls"));
    return (await file.exists()) ? file.text() : "";
  };
  return { at, home, db, git, rr, calls };
}

test.concurrent(
  "words are looked for in the files as they are; finding none is not called an absence",
  owned(async () => {
    const { at, rr } = await repository();
    await Bun.write(join(at, "src/new.ts"), "// not committed\n");
    const found = await rr("text", "not committed");
    expect(found.exit).toBe(0);
    expect(found.out).toBe(
      "src/new.ts:1:// not committed\nRESULT: PASS route=text engine=rg\n",
    );
    const missed = await rr("regex", "nowhere\\d", "src");
    expect(missed.exit).toBe(1);
    expect(missed.err).toContain("no proof of absence");
    expect((await rr("files", "**/*.ts")).out).toContain("src/a.ts\n");
  }),
);

test.concurrent(
  "an index at the present revision answers and says so",
  owned(async () => {
    const { rr, calls } = await repository();
    const said = await rr("about", "a kept value", "--lang", "typescript");
    expect(said.exit).toBe(0);
    expect(said.out).toContain("up to date");
    expect(said.out).toContain("File: src/a.ts:1-1 [typescript]\n");
    expect(await calls()).toBe(
      "search --json --limit=10 --offset=0 --lang=typescript -- a kept value\n",
    );
  }),
);

test.concurrent(
  "an index of any age answers, tells its age, marks rows whose file moved on, and asks for one update after the answer",
  owned(async () => {
    const { at, git, rr, calls } = await repository({
      rows: [
        { file_path: "src/a.ts", content: "export const kept = 1;" },
        { file_path: "src/b.ts", content: "export const moved = 2;" },
        { file_path: "src/gone.ts", content: "export const gone = 3;" },
      ],
    });
    await Bun.write(join(at, "src/b.ts"), "export const other = 2;\n");
    for (let n = 0; n < 60; n += 1)
      await git("commit", "--quiet", "--allow-empty", "-am", `later ${n}`);
    const said = await rr("about", "a kept value");
    expect(said.exit).toBe(0);
    const [first = ""] = said.out.split("\n");
    const until = await git("show", "-s", "--format=%cI", "HEAD~60");
    expect(first).toContain(
      `rr about finds by meaning what was committed until ${until}, and by its words what 60 commit(s) and 1 file(s) brought later`,
    );
    expect(first).not.toContain("rr text");
    expect(said.out).toContain("an update has been started");
    expect(said.out).toContain("src/a.ts:1-1 [typescript]\n");
    expect(said.out).toContain(
      "src/b.ts:1-1 [typescript]  [the file changed since it was indexed]",
    );
    expect(said.out).toContain(
      "src/gone.ts:1-1 [typescript]  [the file is gone since it was indexed]",
    );
    expect(await calls()).toStartWith("search ");
    const again = await rr("about", "a kept value");
    expect(again.out).not.toContain("an update has been started");
  }),
);

test.concurrent(
  "nothing found is an absence only at the present revision",
  owned(async () => {
    const { git, rr } = await repository({ rows: [] });
    const wordings = ["-q", "one", "-q", "two", "-q", "three"];
    const current = await rr("absent", ...wordings);
    expect(current.exit).toBe(1);
    expect(current.err).toContain("RESULT: NO_MATCH route=absent");
    await git("commit", "--quiet", "--allow-empty", "-m", "later");
    const behind = await rr("absent", ...wordings);
    expect(behind.exit).toBe(3);
    expect(behind.err).toContain("RESULT: UNVERIFIED route=absent");
    expect((await rr("absent", "-q", "one")).exit).toBe(2);
  }),
);

test.concurrent(
  "what is nearest in an index that is behind says nothing about an absence",
  owned(async () => {
    const { git, rr } = await repository();
    const wordings = ["-q", "one", "-q", "two", "-q", "three"];
    const current = await rr("absent", ...wordings);
    expect(current.exit).toBe(0);
    expect(current.out).toContain("RESULT: PASS route=absent");
    await git("commit", "--quiet", "--allow-empty", "-m", "later");
    const behind = await rr("absent", ...wordings);
    expect(behind.exit).toBe(3);
    expect(behind.err).toContain("RESULT: UNVERIFIED route=absent");
    expect(behind.out).not.toContain("RESULT: PASS");
    expect(behind.out).toContain("File: src/a.ts");
    expect((await rr("about", "one")).exit).toBe(0);
  }),
);

test.concurrent(
  "an index of a checkout that lacks published commits is not up to date, and no update is started that cannot help",
  owned(async () => {
    const { at, git, home, rr, calls } = await repository({ rows: [] });
    const first = await git("rev-parse", "HEAD");
    await Bun.write(join(at, "src/c.ts"), "export const published = 3;\n");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "published from a workspace");
    await git("update-ref", "refs/remotes/origin/alpha", "HEAD");
    await git("reset", "--quiet", "--hard", first);
    const status = await rr("index", "--status");
    expect(status.out).not.toContain("up to date");
    expect(status.out).toContain("1 commit(s) and 1 file(s) brought later");
    expect(status.out).toContain(
      `1 of these commits are published and not in ${at}`,
    );
    const absent = await rr("absent", "-q", "one", "-q", "two", "-q", "three");
    expect(absent.exit).toBe(3);
    expect(absent.err).toContain("RESULT: UNVERIFIED route=absent");
    expect(absent.out).not.toContain("an update has been started");
    // An update by hand reads the same old files, so it does not end the lag either.
    expect((await rr("index")).out).not.toContain("up to date");
    expect((await calls()).match(/^index$/gmu)).toHaveLength(1);
    // The checkout catches up: one update is all that is missing.
    await git("reset", "--quiet", "--hard", "refs/remotes/origin/alpha");
    expect((await rr("about", "x")).out).toContain(
      "an update has been started",
    );
    expect(home).not.toBe(at);
  }),
);

test.concurrent(
  "a row is compared with the files of the workspace that asks",
  owned(async () => {
    const { at, home, rr } = await repository();
    const workspace = join(home, "ws");
    await mkdir(join(at, ".jj/repo"), { recursive: true });
    await Bun.write(join(workspace, ".jj/repo"), "../../repo/.jj/repo");
    await Bun.write(join(workspace, "src/a.ts"), "export const changed = 1;\n");
    await mkdir(join(workspace, "deep"), { recursive: true });
    const said = await rr("about", "x", "--project", join(workspace, "deep"));
    expect(said.out).toContain("[the file changed since it was indexed]");
  }),
);

test.concurrent(
  "what was published after the index is found by its words, in the same answer and without the checkout",
  owned(async () => {
    const { at, db, git, rr } = await repository();
    // An update was asked for just now, so none starts: one would record whatever HEAD this test has moved to by then.
    await Bun.write(join(db, "AUTO_REINDEX_AT"), "");
    const first = await git("rev-parse", "HEAD");
    const record =
      "# 有限の線形の rank の過程\n\n観測の作用素で予測する時の超過の上界を示す。\n";
    await Bun.write(join(at, "notes/rank.md"), record);
    await Bun.write(join(at, "generated/rank.md"), record);
    await Bun.write(join(at, "notes/other.md"), "# 別の話\n\n天気の予測。\n");
    await Bun.write(
      join(at, "data/claims.jsonl"),
      '{"id":1,"text":"weather"}\n{"id":2,"text":"excess of observable operators under a finite rank"}\n',
    );
    await git("add", ".");
    await git("commit", "--quiet", "-m", "published from a workspace");
    await git("update-ref", "refs/remotes/origin/alpha", "HEAD");
    await git("reset", "--quiet", "--hard", first);
    await Bun.write(
      join(at, ".cocoindex_code/settings.yml"),
      "include_patterns: ['**/*.md', '**/*.ts']\nexclude_patterns: ['generated']\n",
    );
    const said = await rr("about", "観測の作用素による予測の超過の上界");
    const later = said.out.slice(said.out.indexOf("Published after the index"));
    expect(said.exit, said.err).toBe(0);
    expect(later).toContain("File: notes/rank.md:1\n");
    expect(later).not.toContain("generated/rank.md");
    expect(later).not.toContain("notes/other.md");
    // One record of a jsonl, although the settings do not include that ending.
    const english = await rr(
      "about",
      "observable operators excess finite rank",
    );
    expect(english.out).toContain("File: data/claims.jsonl:2\n");
    expect(english.out).not.toContain("weather");
    const elsewhere = await rr(
      "about",
      "観測の作用素による予測の超過の上界",
      "--path",
      "src/**",
    );
    expect(elsewhere.out).toContain("nothing with these words");
    // A folder of records that the settings do not include is answered by words alone, whatever the age of the index.
    await git("reset", "--quiet", "--hard", "refs/remotes/origin/alpha");
    await Bun.write(
      join(at, ".cocoindex_code/settings.yml"),
      "include_patterns: ['**/*.md', '**/*.ts']\nexclude_patterns: ['generated']\n",
    );
    const records = await rr(
      "about",
      "observable operators excess",
      "--path",
      "data",
    );
    expect(records.exit, records.err).toBe(0);
    expect(records.out).toContain("Not in the index, found by their words");
    expect(records.out).toContain("File: data/claims.jsonl:2\n");
    expect(records.out).not.toContain("src/a.ts");
    expect(records.err).toBe("");
    await git("reset", "--quiet", "--hard", first);
    // Words prove no absence.
    const absent = await rr("absent", "-q", "one", "-q", "two", "-q", "three");
    expect(absent.exit).toBe(3);
  }),
);

test.concurrent(
  "an engine that does not answer in time is busy, not empty",
  owned(async () => {
    const { home, rr } = await repository();
    await Bun.write(join(home, "stuck"), "");
    const said = await rr("about", "x", "--timeout-ms", "500");
    expect(said.exit).toBe(75);
    expect(said.err).toContain("BUSY");
  }),
);

test.concurrent(
  "a question that meets the daemon's restart is asked once more",
  owned(async () => {
    const { home, rr } = await repository();
    await Bun.write(join(home, "leaving"), "");
    const said = await rr("about", "x");
    expect(said.exit, said.err).toBe(0);
    expect(said.out).toContain("src/a.ts");
  }),
);

test.concurrent(
  "without an index there is no answer, and none is made by asking",
  owned(async () => {
    const { rr, calls } = await repository({ indexed: false });
    const said = await rr("about", "x");
    expect(said.exit).toBe(3);
    expect(said.err).toContain("NO_INDEX");
    expect(await calls()).toBe("");
  }),
);

test.concurrent(
  "an update of an existing index is never refused, and records the revision it began at",
  owned(async () => {
    const { db, git, rr } = await repository();
    await git("commit", "--quiet", "--allow-empty", "-m", "later");
    const said = await rr("index");
    expect(said.exit, said.err).toBe(0);
    expect(said.out).toContain("up to date");
    expect(await Bun.file(join(db, "INDEXED_AT")).text()).toContain(
      `"head":"${await git("rev-parse", "HEAD")}"`,
    );
  }),
);

test.concurrent(
  "a first index is measured by ccc's interpreter and refused when that cannot be done",
  owned(async () => {
    const { rr, calls } = await repository({
      indexed: false,
      engineFile: true,
    });
    const refused = await rr("index");
    expect(refused.exit).toBe(2);
    expect(refused.err).toContain("cannot measure");
    expect(await calls()).toBe("");
    expect((await rr("index", "--accept-plan")).exit).toBe(0);
  }),
);

test.concurrent(
  "a jj workspace is answered from the repository behind it",
  owned(async () => {
    const { at, home, rr } = await repository();
    const workspace = join(home, "ws");
    await mkdir(join(at, ".jj/repo"), { recursive: true });
    await Bun.write(join(workspace, ".jj/repo"), "../../repo/.jj/repo");
    const said = await rr("about", "x", "--project", workspace);
    expect(said.exit, said.err).toBe(0);
    expect(said.out).toContain(`INDEX: ${at} `);
  }),
);

test.concurrent(
  "a long result reaches a pipe whole",
  owned(async () => {
    const { at, rr } = await repository();
    await Bun.write(join(at, "long.txt"), "needle and more\n".repeat(20_000));
    const { out } = await rr("text", "needle");
    expect(out.match(/needle and more\n/gu)).toHaveLength(20_000);
  }),
);

test.concurrent(
  "roots lists what can be asked; shapes that are not there exit 1; former names work; wrong use exits 2",
  owned(async () => {
    const { at, rr } = await repository();
    expect((await rr("roots")).out).toBe(`${at}\n`);
    expect((await rr("shape", "f(\\(A*\\))")).exit).toBe(1);
    expect((await rr("concept", "--query", "x")).exit).toBe(0);
    expect((await rr("nonsense")).err).toContain(
      "there is no command nonsense",
    );
    expect((await rr("about", "x", "--limit", "many")).exit).toBe(2);
  }),
);

test.concurrent(
  "what the index leaves out is told, and a place it leaves out altogether is no absence",
  owned(async () => {
    const { at, rr } = await repository({ rows: [] });
    await Bun.write(
      join(at, ".cocoindex_code/settings.yml"),
      "include_patterns: ['**/*.ts', '**/*.md']\nexclude_patterns: ['views', '**/skip-*.md']\n",
    );
    await Bun.write(join(at, "data/claims.jsonl"), "{}\n");
    await Bun.write(join(at, "views/deep/a.md"), "x\n");
    await Bun.write(join(at, "notes/skip-this.md"), "x\n");
    await Bun.write(join(at, "notes/read.md"), "x\n");
    const wordings = ["-q", "one", "-q", "two", "-q", "three"];
    const nowhere = await rr("absent", ...wordings, "--path", "data");
    expect(nowhere.exit).toBe(3);
    expect(nowhere.err).toContain(
      "NOT_INDEXED: not in the index, so not read: 1 of 1 files (.jsonl 1)",
    );
    const all = await rr("absent", ...wordings);
    expect(all.err).toContain("not read: 3 of 6 files (.md 2, .jsonl 1)");
    expect(all.err).toContain("route=absent");
    const inside = await rr("about", "one", "--path", "src");
    expect(inside.err).not.toContain("not in the index");
  }),
);

const WORDINGS = ["-q", "one", "-q", "two", "-q", "three"];

/** `name` on rr's PATH: `instead` for the calls that hold `when`, the real program for the others. */
async function failing(
  home: string,
  name: string,
  when: string,
  instead: string,
): Promise<void> {
  const real = Bun.which(name) ?? name;
  await standIn(
    join(home, "bin", name),
    `#!/bin/sh\ncase " $* " in\n  *"${when}"*) ${instead} ;;\nesac\nexec "${real}" "$@"\n`,
  );
}

/** Nothing is found and HEAD is what was indexed: NO_MATCH, unless the published revision, one commit ahead, is read. */
async function publishedAhead() {
  const made = await repository({ rows: [] });
  const first = await made.git("rev-parse", "HEAD");
  await made.git("commit", "--quiet", "--allow-empty", "-m", "published");
  await made.git("update-ref", "refs/remotes/origin/alpha", "HEAD");
  await made.git("reset", "--quiet", "--hard", first);
  return made;
}

for (const [how, when, instead, reason] of [
  ["fails on the published ref", " rev-parse --verify ", "exit 128", "128"],
  [
    "is killed on the published ref",
    " rev-parse --verify ",
    "kill -9 $$",
    "SIGKILL",
  ],
  [
    "is too slow on the published ref",
    " rev-parse --verify ",
    "exec sleep 60",
    "did not end within 10000 ms",
  ],
  ["fails on the count", " rev-list --count HEAD ", "exit 128", "128"],
  [
    "answers no count",
    " rev-list --count HEAD ",
    "exit 0",
    "git rev-list gave no count",
  ],
  [
    "is too slow on the count",
    " rev-list --count HEAD ",
    "exec sleep 60",
    "did not end within 10000 ms",
  ],
] as const)
  test.concurrent(
    `an absence is not told when git ${how}`,
    owned(async () => {
      const { home, rr } = await publishedAhead();
      await failing(home, "git", when, instead);
      const said = await rr("absent", ...WORDINGS);
      expect(said.exit, said.err).toBe(3);
      expect(said.err).toContain("RESULT: UNVERIFIED route=absent");
      expect(said.err).toContain("could not be read");
      expect(said.err).toContain(reason);
    }),
  );

for (const [how, instead, reason] of [
  ["fails", "exit 2", "exited with 2"],
  ["is killed", "kill -9 $$", "SIGKILL"],
  ["is too slow", "exec sleep 60", "did not end within 30000 ms"],
] as const)
  test.concurrent(
    `an absence is not told when rg ${how}`,
    owned(async () => {
      const { home, rr } = await repository({ rows: [] });
      await failing(home, "rg", " --files ", instead);
      const said = await rr("absent", ...WORDINGS);
      expect(said.exit, said.err).toBe(3);
      expect(said.err).toContain("RESULT: UNVERIFIED route=absent");
      expect(said.err).toContain(reason);
    }),
  );

for (const [how, answer, reason] of [
  ["fails", "failed", "exited with 1"],
  ["is killed", "killed", "SIGKILL"],
  ["answers nothing", "", "an answer rr cannot read"],
  ["answers without results", '{"success":true}', "an answer rr cannot read"],
] as const)
  test.concurrent(
    `an absence is not told when ccc ${how}`,
    owned(async () => {
      const { home, rr } = await repository({ rows: [] });
      await Bun.write(join(home, "said"), answer);
      const said = await rr("absent", ...WORDINGS);
      expect(said.exit, said.err).toBe(3);
      expect(said.err).toContain("RESULT: UNVERIFIED route=absent");
      expect(said.err).toContain(reason);
    }),
  );

test.concurrent(
  "an absence is not told when ccc is too slow",
  owned(async () => {
    const { home, rr } = await repository({ rows: [] });
    await Bun.write(join(home, "stuck"), "");
    const said = await rr("absent", ...WORDINGS, "--timeout-ms", "500");
    expect(said.exit, said.err).toBe(3);
    expect(said.err).toContain("RESULT: UNVERIFIED route=absent");
    expect(said.err).toContain("BUSY");
  }),
);

test.concurrent(
  "a stop that nothing foresaw is not told as an absence",
  owned(async () => {
    const { db, rr } = await repository({ rows: [] });
    await chmod(join(db, "INDEXED_AT"), 0);
    const said = await rr("absent", ...WORDINGS);
    expect(said.exit, said.err).toBe(3);
    expect(said.err).toContain("rr stopped");
  }),
);
