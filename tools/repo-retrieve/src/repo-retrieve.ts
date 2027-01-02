#!/usr/bin/env bun
// rr: one door to a repository. It runs rg for words and ccc for meaning, and adds what neither says: how old the index is,
// which rows no longer match the files, and that finding nothing is not the same as there being nothing.
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { leave } from "@dotfiles/shared/src/leave.ts";
import { errorMessage, Result } from "@dotfiles/shared/src/result.ts";
import {
  ageOf,
  cccGrep,
  cccInit,
  cccStatus,
  EXIT,
  exclusionOf,
  loadedProjects,
  pathGlob,
  placeOf,
  projectOf,
  scopeOf,
  searchMeaning,
  stillThere,
  Unanswered,
  updateIndex,
  updateLater,
  type Age,
  type Row,
  type Scope,
} from "#src/ccc.ts";
import { blocksSince, NOTHING, rank, type Later } from "#src/later.ts";
import pkg from "#root/package.json" with { type: "json" };

const HELP = `rr <command> [options]   ask a repository, in words or by meaning

By words (rg; always the files as they are now):
  text '<exact text>' [path...]      rr text 'INDEXED_AT'
  regex '<regex>' [path...]          rr regex 'fn\\s+main' src
  files '<glob>'...                  rr files '**/*.toml'

By meaning (ccc; English or Japanese; the first line says how old the index is):
  about '<meaning>'                  rr about 'retry with backoff' --lang rust --path src
  exists '<what it does>'            before writing a function: what is already there, to read and judge
  absent -q .. -q .. -q ..           before writing "there is none": at least three wordings; says what it did not read
  shape '<code by example>'          rr shape 'foo(\\(ARGS*\\))' --lang python

The index:
  index [--status | --init]          bring it up to date; what ccc says about it; register this folder
  roots                              the repositories that can be asked with --project

Options: --project <folder>, --path/-p, --lang, --limit, --offset, --timeout-ms, --json (about, exists)
  -h, --help  Show help    -V, --version  Show version
  rg: --glob/-g, --ignore-case/-i, --hidden, --context/-C, --files-with-matches/-l, --count/-c, --multiline/-U, --multiline-dotall
Exit: 0 found, 1 not found, 2 wrong use or a program that failed, 3 no index or cannot tell, 75 the engine is busy`;

/** The names of before October 2026; about ten calls in two months still use them. */
const FORMER: Record<string, string> = {
  literal: "text",
  exhaustive: "regex",
  concept: "about",
  battery: "absent",
  structural: "shape",
  definition: "exists",
};

const wrongUse = (message: string) =>
  new Unanswered({ message: `${message}; see rr --help`, exit: EXIT.failed });

const readArgs = (args: string[]) =>
  parseArgs({
    args,
    allowPositionals: true,
    options: {
      query: { type: "string", short: "q", multiple: true, default: [] },
      path: { type: "string", short: "p", multiple: true, default: [] },
      lang: { type: "string", multiple: true, default: [] },
      glob: { type: "string", short: "g", multiple: true, default: [] },
      project: { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      "timeout-ms": { type: "string" },
      context: { type: "string", short: "C" },
      "ignore-case": { type: "boolean", short: "i" },
      hidden: { type: "boolean" },
      "files-with-matches": { type: "boolean", short: "l" },
      count: { type: "boolean", short: "c" },
      multiline: { type: "boolean", short: "U" },
      "multiline-dotall": { type: "boolean" },
      json: { type: "boolean" },
      status: { type: "boolean" },
      init: { type: "boolean" },
      "accept-plan": { type: "boolean" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
    },
  });
type Values = ReturnType<typeof readArgs>["values"];

const NUMBERS = ["limit", "offset", "timeout-ms", "context"] as const;
function numbers(
  values: Values,
): Result<Partial<Record<(typeof NUMBERS)[number], number>>, Unanswered> {
  const read: Partial<Record<(typeof NUMBERS)[number], number>> = {};
  for (const name of NUMBERS) {
    const text = values[name];
    if (text === undefined) continue;
    if (!/^\d+$/u.test(text))
      return Result.err(wrongUse(`--${name} takes a whole number`));
    read[name] = Number(text);
  }
  return Result.ok(read);
}

async function words(
  command: "text" | "regex" | "files",
  folder: string,
  queries: string[],
  values: Values,
): Promise<Result<number, Unanswered>> {
  const [query, ...more] = queries;
  if (command !== "files" && (query === undefined || query === ""))
    return Result.err(wrongUse(`rr ${command} needs what to look for`));
  const globs = [...values.glob, ...(command === "files" ? queries : [])];
  const paths = [...values.path, ...(command === "files" ? [] : more)];
  const args = [
    "--no-config",
    "--color=never",
    ...(command === "files" ? ["--files"] : ["--line-number"]),
    ...(command === "text" ? ["--fixed-strings"] : []),
    ...(
      [
        "ignore-case",
        "hidden",
        "files-with-matches",
        "count",
        "multiline",
        "multiline-dotall",
      ] as const
    ).flatMap((flag) => (values[flag] === true ? [`--${flag}`] : [])),
    ...(values.context === undefined ? [] : [`--context=${values.context}`]),
    ...(values.limit === undefined ? [] : [`--max-count=${values.limit}`]),
    ...globs.map((glob) => `--glob=${glob}`),
    "--",
    ...(command === "files" || query === undefined ? [] : [query]),
    ...paths,
  ];
  const timeoutMs = Number(values["timeout-ms"] ?? 60_000);
  // Its output goes straight through: rr neither holds it nor cuts it.
  const child = Bun.spawn(["rg", ...args], {
    cwd: folder,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    timeout: timeoutMs,
  });
  const code = await child.exited;
  if (child.signalCode !== null)
    return Result.err(
      new Unanswered({
        message: `rg did not end in ${timeoutMs / 1000} s; name a folder`,
        exit: EXIT.failed,
      }),
    );
  if (code === EXIT.found)
    process.stdout.write(`RESULT: PASS route=${command} engine=rg\n`);
  if (code === EXIT.missed)
    process.stderr.write(
      `RESULT: NO_MATCH route=${command} engine=rg; searched ${folder}. ` +
        (command === "files"
          ? "No path matches; the contents were not looked at.\n"
          : "These words are not there. That is no proof of absence: the same thing may be written in other words, in the other language, or " +
            `broken over two lines. Before you write that there is none: rr absent -q .. -q .. -q ..\n`),
    );
  return Result.ok(code);
}

function distance(project: string, age: Age): string {
  const { behind, changed, unreachable, until } = age;
  if (behind === undefined || changed === undefined)
    return "how far behind it is cannot be told";
  if (behind === 0) return "up to date";
  return `rr about finds by meaning what was committed until ${until ?? "a time that cannot be told"}, and by its words what ${behind} commit(s) and ${changed} file(s) brought later${
    unreachable === 0
      ? ""
      : `. ${unreachable} of these commits are published and not in ${project}, whose files the index reads: that checkout has to be brought to alpha@origin before rr index can add them`
  }`;
}

/** One line that belongs to every answer by meaning. */
function ageLine(project: string, age: Age, updating: boolean): string {
  const built =
    age.head === undefined
      ? "built at a revision nobody recorded"
      : `built at ${age.head.slice(0, 12)}, ${age.indexedAt}`;
  return `INDEX: ${project} ${built}; ${distance(project, age)}${updating ? "; an update has been started" : ""}\n`;
}

const cite = (age: Age): string =>
  `head=${age.head ?? "unknown"} indexedAt=${age.indexedAt} behind=${age.behind ?? "unknown"} changed_files=${age.changed ?? "unknown"} cite=${age.indexedAt}+${age.head ?? "unknown"}`;

async function print(
  checkout: string,
  rows: Row[],
  first: number,
  heading: string,
): Promise<void> {
  process.stdout.write(heading);
  const notes = await Promise.all(rows.map((row) => stillThere(checkout, row)));
  for (const [n, row] of rows.entries())
    process.stdout.write(
      `\n--- Result ${first + n} (score: ${row.score.toFixed(3)}) ---\n` +
        `File: ${row.file_path}:${row.start_line}-${row.end_line} [${row.language}]${notes[n] ?? ""}\n${row.content.trimEnd()}\n`,
    );
}

/** What the search did not read, in one line; "" when it read everything. */
function unread({ files, outside }: Scope): string {
  const count = outside.reduce((sum, part) => sum + part.count, 0);
  if (count === 0) return "";
  const kinds = outside
    .slice(0, 5)
    .map((part) => `${part.ending} ${part.count}`);
  return `not in the index, so not read: ${count} of ${files} files (${kinds.join(", ")}); for them use rr text or rr regex`;
}

const LATER_MAX = 5;

/** For each question what came after the index, by its words; or why that could not be read. */
async function foundLater(
  project: string,
  { head, latest }: Age,
  questions: string[],
  path: string | undefined,
): Promise<Result<Later[][], Unanswered>> {
  if (head === undefined) return Result.ok(questions.map(() => []));
  const excluded = await exclusionOf(project);
  if (excluded.isErr()) return Result.err(excluded.error);
  const inside = path === undefined ? undefined : new Bun.Glob(path);
  const blocks = await blocksSince(
    project,
    head,
    latest,
    (file) => !excluded.value(file) && inside?.match(file) !== false,
  );
  return blocks
    .map((held) =>
      questions.map((question) => rank(held, question).slice(0, LATER_MAX)),
    )
    .mapError(
      (error) => new Unanswered({ message: error.message, exit: EXIT.failed }),
    );
}

function printLater(rows: Later[], which: string): void {
  process.stdout.write(
    rows.length === 0
      ? `\n--- ${which}: nothing with these words ---\n`
      : `\n--- ${which}, found by their words ---\n`,
  );
  for (const { file_path, start_line, content } of rows)
    process.stdout.write(
      `\nFile: ${file_path}:${start_line}\n${content.trim()}\n`,
    );
}

async function meaning(
  command: "about" | "exists" | "absent",
  folder: string,
  queries: string[],
  values: Values,
): Promise<Result<number, Unanswered>> {
  const wanted = queries.filter((query) => query.trim() !== "");
  if (command === "absent" ? wanted.length < 3 : wanted.length !== 1)
    return Result.err(
      wrongUse(
        command === "absent"
          ? "rr absent needs at least three wordings, each with -q"
          : `rr ${command} needs one meaning in quotes`,
      ),
    );
  if (values.path.length > 1)
    return Result.err(wrongUse("a search by meaning takes one --path"));
  const place = await placeOf(folder);
  if (place === undefined)
    return Result.err(
      new Unanswered({
        message: `NO_INDEX: ${folder} is in no registered repository; register it with rr index --init, or use rr text`,
        exit: EXIT.noAnswer,
      }),
    );
  const { project, checkout } = place;
  // Of an absence, a question that got no answer says "cannot tell", whatever stopped it.
  const stopped = (error: Unanswered) =>
    Result.err(
      command === "absent"
        ? new Unanswered({
            message: `UNVERIFIED route=absent engine=ccc; ${error.message}`,
            exit: EXIT.noAnswer,
          })
        : error,
    );
  const age = await ageOf(project);
  if (age.isErr()) return stopped(age.error);
  if (age.value === undefined)
    return Result.err(
      new Unanswered({
        message: `NO_INDEX: ${project} has no index yet; make it with rr index, and use rr text meanwhile`,
        exit: EXIT.noAnswer,
      }),
    );
  const [path] = values.path;
  const filter = {
    lang: values.lang,
    path:
      path === undefined ? undefined : await pathGlob(project, folder, path),
    limit: Number(values.limit ?? (command === "absent" ? 3 : 10)),
    offset: Number(values.offset ?? 0),
    timeoutMs: Number(values["timeout-ms"] ?? 60_000),
  };
  // Asked for one place, or for an absence: what the index leaves out there belongs to the answer.
  let left = "";
  let isLeftOut = false;
  if (path !== undefined || command === "absent") {
    const scope = await scopeOf(project, filter.path);
    if (scope.isErr()) return stopped(scope.error);
    const { files, outside } = scope.value;
    left = unread(scope.value);
    isLeftOut =
      files > 0 && files === outside.reduce((sum, part) => sum + part.count, 0);
    // Its files can be searched by their words, which prove no absence.
    if (isLeftOut && command === "absent")
      return Result.err(
        new Unanswered({
          message: `NOT_INDEXED: ${left}. What is indexed: .cocoindex_code/settings.yml of ${project}`,
          exit: EXIT.noAnswer,
        }),
      );
  }
  const found: Row[][] = [];
  for (const query of isLeftOut ? [] : wanted) {
    const rows = await searchMeaning(project, query, filter);
    if (rows.isErr()) return stopped(rows.error);
    found.push(rows.value);
  }
  // Only now, with the answer in hand: an update keeps the engine from answering quickly.
  const current = age.value.behind === 0;
  const { behind, unreachable } = age.value;
  // What the checkout lacks is not added by reading it again.
  const canCatchUp = behind === undefined || behind > unreachable;
  const updating = canCatchUp && !current && (await updateLater(project));
  // In a folder that the index leaves out, all its files count as come after it.
  const since = isLeftOut ? { ...age.value, head: NOTHING } : age.value;
  const later =
    (current && !isLeftOut) || filter.offset > 0
      ? undefined
      : await foundLater(project, since, wanted, filter.path);
  const brought = later?.unwrapOr([]) ?? [];
  const total = [...found, ...brought].reduce(
    (sum, rows) => sum + rows.length,
    0,
  );
  if (values.json === true)
    process.stdout.write(
      `${JSON.stringify({ project, age: age.value, results: found.flat(), later: brought.flat() })}\n`,
    );
  else {
    process.stdout.write(ageLine(project, age.value, updating));
    for (const [n, question] of wanted.entries())
      await print(
        checkout,
        found[n] ?? [],
        filter.offset + 1,
        wanted.length > 1 ? `\n=== ${question}\n` : "",
      ).then(() => {
        const after = brought[n];
        if (after !== undefined)
          printLater(
            after,
            isLeftOut ? "Not in the index" : "Published after the index",
          );
      });
  }
  if (later?.isErr() === true)
    process.stderr.write(
      `what came after the index could not be read: ${later.error.message}\n`,
    );
  if (left !== "" && !isLeftOut) process.stderr.write(`${left}\n`);
  // The nearest is always found, so only a present index can speak of an absence.
  if (total > 0 && (current || command !== "absent")) {
    if (values.json !== true)
      process.stdout.write(
        `\nRESULT: PASS route=${command} engine=ccc; the nearest there is, not a proof that it fits: read them. ${cite(age.value)}\n`,
      );
    return Result.ok(EXIT.found);
  }
  const { untold } = age.value;
  const why =
    untold === undefined
      ? "the index is behind"
      : `how far behind the index is could not be read (${untold})`;
  process.stderr.write(
    current
      ? `RESULT: NO_MATCH route=${command} engine=ccc queries=${wanted.length}; ${cite(age.value)}\n`
      : `RESULT: UNVERIFIED route=${command} engine=ccc queries=${wanted.length}; ${why}, so neither what it found nor what it did not find tells whether this is absent. ${cite(age.value)}\n`,
  );
  return Result.ok(current ? EXIT.missed : EXIT.noAnswer);
}

async function shape(
  folder: string,
  queries: string[],
  values: Values,
): Promise<Result<number, Unanswered>> {
  const [query, ...more] = queries;
  if (query === undefined)
    return Result.err(wrongUse("rr shape needs code by example"));
  const [path] = [...values.path, ...more];
  const said = await cccGrep(
    folder,
    [
      query,
      ...values.lang.map((lang) => `--lang=${lang}`),
      ...(path === undefined ? [] : [`--path=${path}`]),
    ],
    Number(values["timeout-ms"] ?? 60_000),
  );
  return said.map((text) => {
    // The whole answer of ccc grep when nothing has this shape; it exits 0 all the same.
    const missed = ["", "No matches found."].includes(text.trim());
    if (missed)
      process.stderr.write("RESULT: NO_MATCH route=shape engine=ccc-grep\n");
    else
      process.stdout.write(
        `${text.trimEnd()}\nRESULT: PASS route=shape engine=ccc-grep\n`,
      );
    return missed ? EXIT.missed : EXIT.found;
  });
}

async function indexCommand(
  folder: string,
  _queries: string[],
  values: Values,
): Promise<Result<number, Unanswered>> {
  const project = await projectOf(folder);
  if (values.init === true) {
    if (project !== undefined)
      return Result.err(wrongUse(`${folder} is already part of ${project}`));
    return (await cccInit(folder)).map((text) => {
      process.stdout.write(
        `${text.trimEnd()}\nNext: leave out in .cocoindex_code/settings.yml what nobody searches by meaning, then rr index\n`,
      );
      return EXIT.found;
    });
  }
  if (project === undefined)
    return Result.err(
      wrongUse(
        `${folder} is in no registered repository: rr index --init registers it`,
      ),
    );
  const age = await ageOf(project);
  if (age.isErr()) return Result.err(age.error);
  if (values.status === true) {
    if (age.value !== undefined)
      process.stdout.write(ageLine(project, age.value, false));
    return (await cccStatus(project)).map((text) => {
      process.stdout.write(text);
      return EXIT.found;
    });
  }
  const updated = await updateIndex(project, {
    oversize: values["accept-plan"] === true,
  });
  if (updated.isErr()) return Result.err(updated.error);
  process.stdout.write(updated.value);
  const now = await ageOf(project);
  if (now.isOk() && now.value !== undefined)
    process.stdout.write(
      `${ageLine(project, now.value, false)}RESULT: INDEXED project=${project} ${cite(now.value)}\n`,
    );
  return Result.ok(EXIT.found);
}

async function roots(
  _folder: string,
  _queries: string[],
  values: Values,
): Promise<Result<number, Unanswered>> {
  return (await loadedProjects()).map((paths) => {
    process.stdout.write(
      values.json === true
        ? `${JSON.stringify(paths.map((path) => ({ path })))}\n`
        : paths.map((path) => `${path}\n`).join(""),
    );
    return EXIT.found;
  });
}

type Command = (
  folder: string,
  queries: string[],
  values: Values,
) => Promise<Result<number, Unanswered>>;
const COMMANDS: Partial<Record<string, Command>> = {
  text: (...asked) => words("text", ...asked),
  regex: (...asked) => words("regex", ...asked),
  files: (...asked) => words("files", ...asked),
  about: (...asked) => meaning("about", ...asked),
  exists: (...asked) => meaning("exists", ...asked),
  absent: (...asked) => meaning("absent", ...asked),
  shape,
  index: indexCommand,
  roots,
};

async function main(argv: string[]): Promise<Result<number, Unanswered>> {
  const parsed = Result.try({
    try: () => readArgs(argv),
    catch: (cause) => wrongUse(errorMessage(cause)),
  });
  if (parsed.isErr()) return Result.err(parsed.error);
  const { values, positionals } = parsed.value;
  const [given = "", ...rest] = positionals;
  const command = FORMER[given] ?? given;
  if (values.version === true) {
    process.stdout.write(`rr ${pkg.version}\n`);
    return Result.ok(EXIT.found);
  }
  if (values.help === true || command === "") {
    process.stdout.write(`${HELP}\n`);
    return Result.ok(values.help === true ? EXIT.found : EXIT.failed);
  }
  const checked = numbers(values);
  if (checked.isErr()) return Result.err(checked.error);
  const opened = await Result.tryPromise({
    try: () => realpath(resolve(values.project ?? ".")),
    catch: (cause) => wrongUse(`--project: ${errorMessage(cause)}`),
  });
  if (opened.isErr()) return Result.err(opened.error);
  const folder = opened.value;
  const queries = [...values.query, ...rest];
  const run = COMMANDS[command];
  return run === undefined
    ? Result.err(wrongUse(`there is no command ${given}`))
    : run(folder, queries, values);
}

if (import.meta.main) {
  // Left uncaught, a throw would end rr with 1, which says "not found".
  const ran = await Result.tryPromise({
    try: () => main(process.argv.slice(2)),
    catch: (cause) =>
      new Unanswered({
        message: `UNVERIFIED: rr stopped: ${errorMessage(cause)}`,
        exit: EXIT.noAnswer,
      }),
  });
  const ended = ran.andThen((answer) => answer);
  if (ended.isErr()) process.stderr.write(`RESULT: ${ended.error.message}\n`);
  await leave(
    ended.match({ ok: (code) => code, err: (refusal) => refusal.exit }),
  );
}
