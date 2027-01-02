// What rr knows about ccc. ccc alone decides what an update has to compute; rr asks it, and keeps the one fact ccc does not:
// the revision at which an update ended.
import { mkdir, readdir, realpath, stat, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { exists } from "@dotfiles/shared/src/files.ts";
import { run, type ProgramFailure } from "@dotfiles/shared/src/program.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { declaredDbEnv, resolveDbDir } from "#src/ccc-db-dir.ts";
import { uvCccScript } from "#src/ccc-engine.ts";

export const EXIT = { found: 0, missed: 1, failed: 2, noAnswer: 3, busy: 75 };

/** rr cannot answer; `exit` tells a caller whether that is its own mistake, a missing index or a busy engine. */
export class Unanswered extends TaggedError("Unanswered")<{
  message: string;
  exit: number;
}> {}
const unanswered = (message: string, exit = EXIT.failed) =>
  new Unanswered({ message, exit });

const SETTINGS = ".cocoindex_code/settings.yml";
/** A question asks for an update at most this often: while one runs, answers are slow. */
const UPDATE_EVERY_MS = 10 * 60_000;
const UPDATE_TIMEOUT_MS = 60 * 60_000;
/** A first index computes everything on the one GPU that all repositories share; an update computes what changed. */
const FIRST_INDEX_BYTES_MAX = 40_000_000;

const isFile = async (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isFile(),
    // Not a file that can be used: the search goes on in the folder above.
    () => false,
  );

/** The ccc project that holds `start`, and the checkout there. A jj workspace has the index of the repository behind it. */
export async function placeOf(
  start: string,
): Promise<{ project: string; checkout: string } | undefined> {
  for (let at = resolve(start); ; at = dirname(at)) {
    const pointer = join(at, ".jj/repo");
    if (await isFile(pointer)) {
      const target = (await Bun.file(pointer).text()).trim();
      const repository = dirname(
        dirname(await realpath(resolve(dirname(pointer), target))),
      );
      return (await isFile(join(repository, SETTINGS)))
        ? { project: repository, checkout: at }
        : undefined;
    }
    if (await isFile(join(at, SETTINGS))) return { project: at, checkout: at };
    if (dirname(at) === at) return undefined;
  }
}

export const projectOf = async (start: string): Promise<string | undefined> =>
  (await placeOf(start))?.project;

/** The engine itself: `ccc` on PATH is this repository's entry, which sends index work here. */
const engine = (): string => uvCccScript(homedir());

async function ask(
  project: string,
  args: string[],
  timeoutMs: number,
): Promise<Result<string, ProgramFailure | Unanswered>> {
  const env = await declaredDbEnv();
  if (env.isErr()) return Result.err(unanswered(env.error.message));
  const answered = await run([engine(), ...args], {
    cwd: project,
    env: env.value,
    timeoutMs,
  });
  return answered.map(({ stdout, stderr }) => stdout + stderr);
}

const Row = z.object({
  file_path: z.string(),
  language: z.string(),
  content: z.string(),
  start_line: z.number(),
  end_line: z.number(),
  score: z.number(),
});
export type Row = z.output<typeof Row>;
const Answer = jsonOf(
  z.object({
    success: z.boolean(),
    results: z.array(Row).optional(),
    message: z.string().nullish(),
  }),
);

export type Filter = {
  lang: string[];
  path: string | undefined;
  limit: number;
  offset: number;
  timeoutMs: number;
};

const daemonLeft = (
  answered: Result<string, ProgramFailure | Unanswered>,
): boolean =>
  answered
    .match({
      ok: (said) => said,
      err: (error) =>
        error._tag === "ProgramFailed" ? error.stdout + error.stderr : "",
    })
    .includes("Connection to daemon lost");

export async function searchMeaning(
  project: string,
  query: string,
  filter: Filter,
): Promise<Result<Row[], Unanswered>> {
  const search = [
    "search",
    "--json",
    `--limit=${filter.limit}`,
    `--offset=${filter.offset}`,
    ...filter.lang.map((lang) => `--lang=${lang}`),
    ...(filter.path === undefined ? [] : [`--path=${filter.path}`]),
    "--",
    query,
  ];
  const first = await ask(project, search, filter.timeoutMs);
  // The daemon leaves to read changed settings, or after an idle time, and systemd starts it again: the question that met
  // that moment is asked once more.
  const answered = daemonLeft(first)
    ? await ask(project, search, filter.timeoutMs)
    : first;
  if (answered.isErr()) {
    const { error } = answered;
    if (error._tag === "ProgramTimedOut")
      return Result.err(
        unanswered(
          `BUSY: ccc did not answer in ${filter.timeoutMs / 1000} s, which happens while it updates an index; ask again, or use rr text`,
          EXIT.busy,
        ),
      );
    const said =
      error._tag === "ProgramFailed"
        ? Answer.safeParse(error.stdout).data?.message
        : undefined;
    return Result.err(unanswered(`ccc search: ${said ?? error.message}`));
  }
  const from = answered.value.indexOf("{");
  const parsed = Answer.safeParse(answered.value.slice(Math.max(0, from)));
  // ccc names its results even when there are none: an answer without them is not an empty one.
  return parsed.success &&
    parsed.data.success &&
    parsed.data.results !== undefined
    ? Result.ok(parsed.data.results)
    : Result.err(
        unanswered(
          `ccc search: ${parsed.data?.message ?? "an answer rr cannot read"}`,
        ),
      );
}

/** Whether the checkout still holds what the index returned: the text of the row, in its file. */
export async function stillThere(checkout: string, row: Row): Promise<string> {
  const read = await Result.tryPromise({
    try: () => Bun.file(join(checkout, row.file_path)).text(),
    catch: (cause) => unanswered(errorMessage(cause)),
  });
  if (read.isErr()) return "  [the file is gone since it was indexed]";
  return read.value.includes(row.content.trim())
    ? ""
    : "  [the file changed since it was indexed]";
}

const Watermark = jsonOf(
  z.object({ head: z.string().nullable(), indexedAt: z.string() }),
);
export type Age = {
  /** What the answer is for: the published version, or the checkout where nothing is published. */
  latest: string;
  head: string | undefined;
  /** When that revision was committed: what came until then is found by meaning. */
  until: string | undefined;
  indexedAt: string;
  /** Commits and files that the checkout or the published version has and the index does not. */
  behind: number | undefined;
  changed: number | undefined;
  /** Published commits that the checkout lacks: an update reads its files, so it cannot bring them in. */
  unreachable: number;
  /** Why git did not tell how far behind the index is; `behind` is then unknown, never 0. */
  untold: string | undefined;
};

/** What every session publishes to, as this repository last saw it. */
const PUBLISHED = "refs/remotes/origin/alpha";

const askGit = async (project: string, ...args: string[]) =>
  (
    await run(["git", "--no-optional-locks", "-C", project, ...args], {
      timeoutMs: 10_000,
    })
  ).map(({ stdout }) => stdout.trim());

/** For what the verdict on an absence does not rest on. */
const git = async (project: string, ...args: string[]) =>
  (await askGit(project, ...args)).unwrapOr(undefined);

/** The published revision, undefined where nothing is published; git says that with exit 1, every other end is a failure. */
async function publishedOf(
  project: string,
): Promise<Result<string | undefined, ProgramFailure>> {
  const asked = await askGit(
    project,
    "rev-parse",
    "--verify",
    "--quiet",
    PUBLISHED,
  );
  return asked.isErr() &&
    asked.error._tag === "ProgramFailed" &&
    asked.error.exitCode === 1
    ? Result.ok(undefined)
    : asked;
}

/** How many commits the tips have and `head` has not. */
async function countSince(
  project: string,
  tips: Result<string[], ProgramFailure>,
  head: string,
): Promise<Result<number, ProgramFailure | Unanswered>> {
  if (tips.isErr()) return Result.err(tips.error);
  const asked = await askGit(
    project,
    "rev-list",
    "--count",
    ...tips.value,
    `^${head}`,
  );
  if (asked.isErr()) return Result.err(asked.error);
  return /^\d+$/u.test(asked.value)
    ? Result.ok(Number(asked.value))
    : Result.err(unanswered("git rev-list gave no count"));
}

/** Where ccc keeps the project's index, once there is one. */
async function indexOf(
  project: string,
): Promise<Result<string | undefined, Unanswered>> {
  const env = await declaredDbEnv();
  if (env.isErr()) return Result.err(unanswered(env.error.message));
  const folder = await resolveDbDir(project, env.value);
  if (folder.isErr()) return Result.err(unanswered(folder.error.message));
  return Result.ok(
    (await exists(join(folder.value, "target_sqlite.db")))
      ? folder.value
      : undefined,
  );
}

/** How old the index is, or undefined when there is none. */
export async function ageOf(
  project: string,
): Promise<Result<Age | undefined, Unanswered>> {
  const folder = await indexOf(project);
  if (folder.isErr()) return Result.err(folder.error);
  if (folder.value === undefined) return Result.ok(undefined);
  const mark = Bun.file(join(folder.value, "INDEXED_AT"));
  const known = (await mark.exists())
    ? Watermark.safeParse(await mark.text()).data
    : undefined;
  const head = known?.head ?? undefined;
  const published = await publishedOf(project);
  const latest =
    published.isOk() && published.value !== undefined ? PUBLISHED : "HEAD";
  const tips = ["HEAD", latest];
  // Without knowing what is published, a count up to HEAD alone could call an old index current.
  const counted =
    head === undefined
      ? undefined
      : await countSince(
          project,
          published.map(() => tips),
          head,
        );
  const [lacking = "0", ...names] =
    head === undefined
      ? []
      : await Promise.all([
          git(project, "rev-list", "--count", `HEAD..${latest}`),
          ...tips.map((tip) => git(project, "diff", "--name-only", head, tip)),
        ]);
  const until =
    head === undefined
      ? undefined
      : await git(project, "show", "-s", "--format=%cI", head);
  const files = names.flatMap((text) => text?.split("\n") ?? []);
  return Result.ok({
    latest,
    head,
    until,
    indexedAt: known?.indexedAt ?? "unknown",
    behind: counted?.isOk() === true ? counted.value : undefined,
    untold: counted?.isErr() === true ? counted.error.message : undefined,
    changed:
      names.length === 0 || names.includes(undefined)
        ? undefined
        : new Set(files.filter(Boolean)).size,
    unreachable: Number(lacking),
  });
}

const Size = jsonOf(
  z.object({
    bytes: z.number(),
    files: z.number(),
    folders: z.array(z.string()),
  }),
);

/** Refuses a first index that would hold the GPU for long. ccc's own matcher says which files count. */
async function firstIndexRefusal(
  project: string,
): Promise<Unanswered | undefined> {
  if (!(await exists(engine())))
    return unanswered("ccc is not installed: run `mise run cc:install-mcp`");
  const script = await Bun.file(engine()).text();
  const python = /^#!(\S+)/u.exec(script)?.[1] ?? "python3";
  const measured = await run(
    [
      python,
      join(REPO_ROOT, "tools/repo-retrieve/src/ccc_first_size.py"),
      project,
    ],
    { timeoutMs: 120_000 },
  );
  if (measured.isErr())
    return unanswered(`cannot measure ${project}: ${measured.error.message}`);
  const size = Size.safeParse(measured.value.stdout).data;
  if (size === undefined)
    return unanswered(`cannot measure ${project}: an answer rr cannot read`);
  return size.bytes <= FIRST_INDEX_BYTES_MAX
    ? undefined
    : unanswered(
        `refused: a first index of ${size.files} files would compute ${size.bytes} bytes, more than ${FIRST_INDEX_BYTES_MAX}. ` +
          `Largest folders: ${size.folders.join(", ")}. Exclude what nobody searches by meaning in ${SETTINGS}`,
      );
}

/** Brings the index to the present revision. ccc computes what changed and goes on when this caller is gone. */
export async function updateIndex(
  project: string,
  options: { oversize: boolean },
): Promise<Result<string, Unanswered>> {
  const before = await indexOf(project);
  if (before.isErr()) return Result.err(before.error);
  if (before.value === undefined && !options.oversize) {
    const refusal = await firstIndexRefusal(project);
    if (refusal !== undefined) return Result.err(refusal);
  }
  // The revision before the update: a file committed while it runs may be missing, so it is not claimed.
  const head = await git(project, "rev-parse", "HEAD");
  const updated = await ask(project, ["index"], UPDATE_TIMEOUT_MS);
  if (updated.isErr())
    return Result.err(unanswered(`ccc index: ${updated.error.message}`));
  const folder = await indexOf(project);
  if (folder.isErr()) return Result.err(folder.error);
  if (folder.value === undefined)
    return Result.err(
      unanswered(`ccc index ended, but there is no index for ${project}`),
    );
  const indexedAt = Temporal.Now.instant().toString({
    smallestUnit: "second",
  });
  await Bun.write(
    join(folder.value, "INDEXED_AT"),
    `${JSON.stringify({ head: head ?? null, indexedAt, source: "index" })}\n`,
  );
  return Result.ok(updated.value);
}

/** Starts an update that outlives this command, unless one was asked for a short while ago. True when started. */
export async function updateLater(project: string): Promise<boolean> {
  const folder = await indexOf(project);
  if (folder.isErr() || folder.value === undefined) return false;
  const asked = join(folder.value, "AUTO_REINDEX_AT");
  const now = Temporal.Now.instant().epochMilliseconds;
  const last = await stat(asked).then(
    (info) => info.mtimeMs,
    // Never asked.
    () => 0,
  );
  if (now - last < UPDATE_EVERY_MS) return false;
  await mkdir(dirname(asked), { recursive: true });
  await Bun.write(asked, `${now}\n`);
  await utimes(asked, now / 1000, now / 1000);
  Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "repo-retrieve.ts"),
      "index",
      "--project",
      project,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true },
  ).unref();
  return true;
}

export const cccStatus = (project: string) =>
  ask(project, ["status"], 30_000).then((said) =>
    said.mapError((error) => unanswered(`ccc status: ${error.message}`)),
  );

export const cccGrep = (project: string, args: string[], timeoutMs: number) =>
  ask(project, ["grep", ...args], timeoutMs).then((said) =>
    said.mapError((error) => unanswered(`ccc grep: ${error.message}`)),
  );

/** Registers a folder: ccc writes its settings and starts nothing. */
export const cccInit = (folder: string) =>
  ask(folder, ["init"], 60_000).then((said) =>
    said.mapError((error) => unanswered(`ccc init: ${error.message}`)),
  );

/** The projects the daemon has loaded, without copies: jj workspaces and caches. */
export async function loadedProjects(): Promise<Result<string[], Unanswered>> {
  const said = await ask(process.cwd(), ["daemon", "status"], 10_000);
  if (said.isErr())
    return Result.err(unanswered(`ccc daemon status: ${said.error.message}`));
  const paths = [...said.value.matchAll(/^\s+(\/.+?) \[[^\]]+\]$/gmu)]
    .map(([, path = ""]) => path)
    .filter((path) => !/\/\.cache\/|\.ws\/ws_/u.test(path));
  const present = await Promise.all(paths.map((path) => exists(path)));
  return Result.ok(paths.filter((_, index) => present[index] === true));
}

/** ccc's --path is a glob; a folder means everything below it. */
export async function pathGlob(
  project: string,
  folder: string,
  path: string,
): Promise<string> {
  const target = resolve(folder, path);
  const listed = await readdir(target).then(
    () => true,
    // Not a folder: the caller's own file or pattern.
    () => false,
  );
  const inside = relative(folder, target).split(sep).join("/");
  if (!listed || inside.startsWith("..") || project === "") return path;
  return inside === ""
    ? "**"
    : `${inside.replaceAll(/[*?[]/gu, (sign) => `[${sign}]`)}/**`;
}

const Settings = z.looseObject({
  include_patterns: z.array(z.string()).nullish(),
  exclude_patterns: z.array(z.string()).nullish(),
});
export type Scope = {
  files: number;
  /** Files that a search by meaning never reads, by ending, the most first. */
  outside: { ending: string; count: number }[];
};

/** A path and the folders above it: an exclusion may name a folder, and then holds for everything below. */
const above = (file: string): string[] =>
  file.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"));

async function settingsOf(
  project: string,
): Promise<Result<z.output<typeof Settings>, Unanswered>> {
  const path = join(project, SETTINGS);
  const read = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      Bun.YAML.parse(await Bun.file(path).text()),
    catch: (cause) => unanswered(`${path}: ${errorMessage(cause)}`),
  });
  if (read.isErr()) return Result.err(read.error);
  const settings = Settings.safeParse(read.value);
  return settings.success
    ? Result.ok(settings.data)
    : Result.err(unanswered(`${path}: ${settings.error.message}`));
}

/** Whether the settings exclude a path; an ending that they do not include is no exclusion. */
export async function exclusionOf(
  project: string,
): Promise<Result<(path: string) => boolean, Unanswered>> {
  return (await settingsOf(project)).map((settings) => {
    const patterns = (settings.exclude_patterns ?? []).map(
      (pattern) => new Bun.Glob(pattern),
    );
    return (path) =>
      above(path).some((part) =>
        patterns.some((pattern) => pattern.match(part)),
      );
  });
}

/** What of the files under `glob` (all without one) the settings leave out of the index. */
export async function scopeOf(
  project: string,
  glob: string | undefined,
): Promise<Result<Scope, Unanswered>> {
  const settings = await settingsOf(project);
  if (settings.isErr()) return Result.err(settings.error);
  const excludes = await exclusionOf(project);
  if (excludes.isErr()) return Result.err(excludes.error);
  const listed = await run(
    ["rg", "--files", ...(glob === undefined ? [] : ["--glob", glob]), "."],
    { cwd: project, timeoutMs: 30_000 },
  );
  // rg ends with 1 when no file fits.
  if (
    listed.isErr() &&
    !(listed.error._tag === "ProgramFailed" && listed.error.exitCode === 1)
  )
    return Result.err(unanswered(listed.error.message));
  const files = listed.isErr()
    ? []
    : listed.value.stdout
        .trim()
        .split("\n")
        .filter((file) => file !== "")
        .map((file) => file.replace(/^\.\//u, ""));
  const included = settings.value.include_patterns?.map(
    (pattern) => new Bun.Glob(pattern),
  );
  const counts = new Map<string, number>();
  for (const file of files) {
    const inside =
      included?.some((pattern) => pattern.match(file)) !== false &&
      !excludes.value(file);
    if (inside) continue;
    const name = file.slice(file.lastIndexOf("/") + 1);
    const ending = name.includes(".", 1)
      ? name.slice(name.lastIndexOf("."))
      : name;
    counts.set(ending, (counts.get(ending) ?? 0) + 1);
  }
  return Result.ok({
    files: files.length,
    outside: [...counts]
      .map(([ending, count]) => ({ ending, count }))
      .toSorted((a, b) => b.count - a.count),
  });
}
