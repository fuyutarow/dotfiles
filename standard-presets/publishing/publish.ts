#!/usr/bin/env bun
// Recording and publishing in a jj repository. Consumer: the shared tasks beside it, in dotfiles and in every repository that names them by
// a commit (standard-presets/README.md). There mise fetches this folder alone and installs no package, so it imports nothing but Bun.
//
// A session records and publishes only in a workspace of its own (`agx ws add`); the shared checkout is its owner's, who
// publishes there whatever it holds.
//
//   publish.ts commit -m "<message>" -- <path>...   record exactly the named files; nothing shared moves, nothing is checked
//   publish.ts push                                 the only way to the shared alpha: put the commits below @ on the newest
//     alpha@origin, leave out what another checkout stands on, check that very tree in a checkout of its own, and push it.
//     When someone came first it starts again, up to ATTEMPTS times. No option skips the check.
//   publish.ts check [<revision>]                   run check:parts here, or on a checkout of that revision, and record that
//                                                   the content passed. One whole check runs on this machine at a time; others wait
//   publish.ts link                                 make .oxlint a link to the shared lint level of the commit that is named
//   publish.ts skills                               fetch and link the agent skills of [skills]; a failure is told and stops nothing
//   publish.ts raise                                name the newest dotfiles in mise.toml, with the Bun and jj that it brings
//   publish.ts start                                refuse a README that does not begin with the shared way to start
//   publish.ts require <revision>                   print where that content passed, or exit 1; a deploy asks
//
// What differs between repositories is in their tasks. In the checkout itself:
//   check:parts    everything, tests included. Installs what it needs, as push:check does. Its Bun tests start through
//                  suite.ts beside this file. A test runner that retries writes a JUnit file to $CHECK_REPORT, and what
//                  passed only on a second try is named in the record.
// In the tree that leaves:
//   push:check     required; what must hold. Installs what it needs, since the checkout is new.
//   push:release   optional; changes files, such as versions, and prints the title of the commit that will hold them.
//   push:publish   optional; gets the commit id and moves the remote alpha to it, in place of jj git push. Whether the
//                  commit left, came second or was refused, the remote decides, not the exit code.
// In mise.toml, [vars] push_leaves_out = "<folder> ..." keeps those top folders out of that checkout: no check of the push sees them.
// [vars] push_requires = "check" lets only a content leave that the whole check has passed; push runs it when there is no record.
// Exit: 0 done, or nothing to push; 1 refused, the shared branch untouched; 2 usage.
import { existsSync, rmSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";
import { dlopen, FFIType } from "bun:ffi";

const ATTEMPTS = 3;
const BRANCH = "alpha";
const REMOTE = `${BRANCH}@origin`;
/** What a push rests on: the shared branch, or, before the first push, the empty history. */
const BASE = `heads(present(${REMOTE}) | root())`;

/** A refusal is a value with a tag; a jj that fails where it has nothing to refuse is a defect and throws. */
type Refused<Tag extends string> = { ok: false; tag: Tag; message: string };
type Outcome<Value, Tag extends string> =
  | { ok: true; value: Value }
  | Refused<Tag>;
const done = <Value>(value: Value): { ok: true; value: Value } => ({
  ok: true,
  value,
});
const refuse = <Tag extends string>(
  tag: Tag,
  message: string,
): Refused<Tag> => ({ ok: false, tag, message });

type Refusal =
  /** The repository has no remote to publish to. */
  | "NoRemote"
  /** The remote holds something, but no alpha: it may be another repository. */
  | "NoSharedBranch"
  /** alpha@origin and these commits have no commit in common; a rebase would mix two repositories. */
  | "UnrelatedHistory"
  /** A session, in the checkout that its owner and other sessions share. */
  | "SharedCheckout"
  /** A commit that another checkout also stands on would leave with this push. */
  | "OthersUnpushed"
  /** The commits do not fit on the newest alpha@origin. */
  | "DoesNotFit"
  /** push:release refused. */
  | "ReleaseRefused"
  /** The tree that would leave does not pass; the checks printed why. */
  | "TreeRefused"
  /** Someone pushed first; the caller starts again. */
  | "CameSecond"
  /** The remote refused for another reason. */
  | "RemoteRefused";

/** What a repository does to the tree that leaves. */
type Steps = {
  /** Changes files and returns the title of the commit that will hold them, or "" when it changed none. */
  release: (
    tree: string,
  ) => Promise<Outcome<string, "ReleaseRefused" | "TreeRefused">>;
  check: (tree: string) => Promise<boolean>;
  /** Moves the remote by the repository's own way; false when it has none. */
  publish?: (tree: string, target: string) => Promise<boolean>;
};

const say = (line: string): void => {
  process.stdout.write(`push: ${line}\n`);
};

/** The flock of libc, loaded when the first lock is taken. */
const libc = (() => {
  let loaded: ((fd: number) => number) | undefined;
  return (fd: number): number => {
    if (loaded === undefined) {
      const { symbols } = dlopen(
        process.platform === "darwin"
          ? "/usr/lib/libSystem.B.dylib"
          : "libc.so.6",
        { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } },
      );
      // LOCK_EX | LOCK_NB
      loaded = (handle) => symbols.flock(handle, 2 | 4);
    }
    return loaded(fd);
  };
})();

/**
 * An exclusive flock(2) on `file`, which the system drops when its holder dies, on a handle that is closed on exec, so that no child
 * keeps it. It is asked for again and again, not waited for in the call, so that signals are handled meanwhile. `wait` is asked once,
 * when another holds the lock; without its yes there is no lock and no handle.
 */
async function flocked(
  file: string,
  pollMs: number,
  wait: () => Promise<boolean> = () => Promise.resolve(true),
) {
  // Node opens every file with O_CLOEXEC.
  const handle = await open(file, "a");
  let waited = false;
  while (libc(handle.fd) !== 0) {
    // Before the first question, so that a holder that has only just taken the lock has written who it is.
    await Bun.sleep(pollMs);
    if (waited) continue;
    if (!(await wait())) {
      await handle.close();
      return null;
    }
    waited = true;
  }
  return {
    handle,
    waited,
    [Symbol.asyncDispose]: () => handle.close(),
  };
}

/** The store of the workspace around `cwd`: the folder that `.jj/repo` is, or names in a file, relative to `.jj`. */
async function storeOf(cwd: string): Promise<string | undefined> {
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    const repo = join(folder, ".jj", "repo");
    const info = await stat(repo).catch(() => null);
    if (info !== null)
      return info.isDirectory()
        ? repo
        : resolve(folder, ".jj", await readFile(repo, "utf8"));
    if (folder === dirname(folder)) return undefined;
  }
}

const STORE_LOCK_POLL_MS = 5;

/**
 * Runs one jj command while no other publish.ts runs one on the same store: jj does not wait for the lock of a Git reference that
 * another jj holds. The lock file is in the store: Git never looks into .jj, and jj reads only the files that it names. A repository
 * task, a person and another program take no such lock. Outside a repository there is nothing to lock.
 */
async function inTurn<Value>(
  cwd: string,
  command: () => PromiseLike<Value>,
): Promise<Value> {
  const store = await storeOf(cwd);
  if (store === undefined) return command();
  await using _lock = await flocked(
    join(store, "publishing.lock"),
    STORE_LOCK_POLL_MS,
  );
  // Awaited here: a returned promise would lose the lock while it runs.
  return await command();
}

/**
 * In a store with several workspaces, a jj that imports the Git references can meet another process that moves them. It stops before
 * it has done its own work, so the same command is safe to repeat. No other failure is.
 */
const REFERENCE_RACE =
  /Failed to import refs from underlying Git repo[\s\S]*Could not traverse reference directory[\s\S]*No such file or directory \(os error 2\)/u;
const RACE_TRIES = 5;
const RACE_PAUSE_MS = 200;

export const jj = (cwd: string, args: string[], tried = 1): Promise<string> => {
  const run = inTurn(cwd, () => $`jj ${args}`.cwd(cwd).quiet().text());
  // Any other failure is the one of this run, as it is.
  return run.catch((error: unknown) =>
    tried < RACE_TRIES &&
    REFERENCE_RACE.test(Object.assign({ stderr: "" }, error).stderr)
      ? Bun.sleep(RACE_PAUSE_MS * tried).then(() => jj(cwd, args, tried + 1))
      : run,
  );
};

/** Filesets for exactly these files, whatever characters their names have. */
export const exactly = (files: string[]): string[] =>
  [...new Set(files)].map((file) => `root-file:${JSON.stringify(file)}`);

/** Both names of each changed file; `--name-only` gives a renamed file's new name alone. */
export async function changedFiles(
  cwd: string,
  range: string[],
): Promise<{ from: string; to: string }[]> {
  const text = await jj(cwd, [
    "diff",
    ...range,
    "-T",
    'source.path() ++ "\\0" ++ target.path() ++ "\\n"',
  ]);
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [from = "", to = ""] = line.split("\0");
      return { from, to };
    });
}

/** The commit id of a revset that names one commit, or "" when it names none. */
export const commitId = async (cwd: string, revset: string): Promise<string> =>
  (
    await jj(cwd, [
      "log",
      "--no-graph",
      "-r",
      `present(${revset})`,
      "-T",
      "commit_id",
    ])
  ).trim();

/** `agx ws add` makes <repo>.ws/ws_<slug>, a checkout with one writer. Any other checkout is shared. */
export const isOwnWorkspace = (root: string): boolean =>
  dirname(root).endsWith(".ws") && basename(root).startsWith("ws_");

/** Who runs this command: the agent's session, which survives a new login, or the person at the terminal. */
export function writerId(env: NodeJS.ProcessEnv = process.env): string {
  const claude = env["CLAUDE_CODE_SESSION_ID"] ?? "";
  if (claude !== "") return `claude:${claude}`;
  const codex = env["CODEX_SESSION_ID"] ?? "";
  if (codex !== "") return `codex:${codex}`;
  return `person:${userInfo().username}`;
}

/** The workspace names of checkoutOf. */
const CHECKOUT = /^push-[0-9a-f]{8}$/u;

/** The trailer that tells who recorded a commit; never typed by hand, and no gate reads it. */
export const WRITER = "Written-In";

/**
 * Refuses a session in a shared checkout: what several write there leaves together. A session whose environment does not
 * name it counts as a person, so this stops a mistake, not an intent.
 */
function ownPlace(
  root: string,
  writer: string,
): Outcome<void, "SharedCheckout"> {
  if (writer.startsWith("person:") || isOwnWorkspace(root))
    return done(undefined);
  return refuse(
    "SharedCheckout",
    `${root} is shared; a session works in a workspace of its own. Nothing changed. Here:
  agx ws add <slug>
  jj squash --from @ --into ws_<slug>@ -- <your files>    # moves them there; name only yours
then in ${root}.ws/ws_<slug>:
  jj workspace update-stale
What is already committed here, the owner publishes with mise run push.`,
  );
}

/** The link to the shared lint level names a folder of this machine, so no commit may hold it. */
const LINK = ".oxlint";
const recordedLink = async (tree: string): Promise<boolean> => {
  const listed = await inTurn(tree, () =>
    $`jj file list -T ${'file_type ++ " " ++ path ++ "\\n"'} ${exactly([LINK])}`
      .cwd(tree)
      .nothrow()
      .quiet(),
  );
  return listed.stdout.toString().startsWith("symlink ");
};

/**
 * jj records the link when it looks before .gitignore names it, and an ignored file that is recorded stays so. What is not ignored yet
 * stays recorded here, and push refuses it.
 */
async function forgetLink(root: string): Promise<void> {
  if (await recordedLink(root))
    await inTurn(root, () =>
      $`jj file untrack ${exactly([LINK])}`.cwd(root).nothrow().quiet(),
    );
}

const under = (path: string, file: string): boolean =>
  path === "." ||
  file === path ||
  file.startsWith(`${path.replace(/\/$/u, "")}/`);

/** The message with its writer in the last paragraph of trailers, or in one of its own. */
export function signed(message: string, writer: string): string {
  const text = message.trimEnd();
  const last = text.split("\n\n").slice(1).at(-1) ?? "";
  const trailers =
    last !== "" &&
    last.split("\n").every((line) => /^[A-Za-z][\w-]*: \S/u.test(line));
  return `${text}${trailers ? "\n" : "\n\n"}${WRITER}: ${writer}\n`;
}

export async function commit(
  cwd: string,
  message: string,
  named: string[],
  writer = writerId(),
): Promise<Outcome<string, "CommitRefused" | "SharedCheckout">> {
  const root = (await jj(cwd, ["root"])).trim();
  const place = ownPlace(root, writer);
  if (!place.ok) return place;
  await forgetLink(root);
  // jj leaves a new file above snapshot.max-new-file-size out with a warning; the commit would lose it silently.
  const snapshot = await inTurn(root, () =>
    $`jj status`.cwd(root).nothrow().quiet(),
  );
  const warning = snapshot.stderr.toString().trim();
  if (snapshot.exitCode !== 0 || warning.includes("Refused to snapshot"))
    return refuse("CommitRefused", `jj did not record every file:\n${warning}`);
  if (named.includes(".") && !isOwnWorkspace(root))
    return refuse(
      "CommitRefused",
      "`.` takes every change here, and other sessions write in this checkout: name the files",
    );
  const changed = await changedFiles(root, ["-r", "@"]);
  const unknown = named.filter(
    (path) =>
      !changed.some((file) => under(path, file.from) || under(path, file.to)),
  );
  if (unknown.length > 0)
    return refuse("CommitRefused", `no change at ${unknown.join(", ")}`);
  // A rename is one change: both of its names, or the old file stays.
  const files = changed.flatMap(({ from, to }) =>
    named.some((path) => under(path, from) || under(path, to))
      ? [from, to]
      : [],
  );
  await jj(root, [
    "commit",
    "-m",
    signed(message, writer),
    "--",
    ...exactly(files),
  ]);
  return done(
    (
      await jj(root, [
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        'commit_id.short() ++ " " ++ description.first_line()',
      ])
    ).trim(),
  );
}

type Unpushed = {
  id: string;
  change: string;
  writer: string;
  title: string;
};
async function commitsIn(root: string, revset: string): Promise<Unpushed[]> {
  const text = await jj(root, [
    "log",
    "--no-graph",
    "--reversed",
    "-r",
    revset,
    "-T",
    `commit_id.short() ++ "\\0" ++ change_id ++ "\\0" ++ trailers.filter(|t| t.key() == "${WRITER}").map(|t| t.value()).join(" ") ++ "\\0" ++ description.first_line() ++ "\\n"`,
  ]);
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [id = "", change = "", writer = "", title = ""] = line.split("\0");
      return { id, change, writer, title };
    });
}

/**
 * What leaves, from the bottom up. From a shared checkout, everything. From a workspace of one's own, not what another
 * checkout also stands on; refuses when such a commit lies below one's own, or nothing else is there.
 */
async function leaving(
  root: string,
  commits: Unpushed[],
): Promise<Outcome<Unpushed[], "OthersUnpushed">> {
  if (!isOwnWorkspace(root)) return done(commits);
  const names = await jj(root, ["workspace", "list", "-T", 'name ++ "\\n"']);
  // A push or a check that runs now has its commit checked out too, and nobody writes there.
  const own = names
    .split("\n")
    .filter((name) => CHECKOUT.test(name))
    .map((name) => ` ~ present("${name}"@)`);
  const elsewhere = await commitsIn(
    root,
    `${BASE}..@- & ::(working_copies() ~ @${own.join("")})`,
  );
  const foreign = new Set(elsewhere.map(({ change }) => change));
  const first = commits.findIndex(({ change }) => foreign.has(change));
  if (first === -1) return done(commits);
  const above = commits.slice(first);
  if (first > 0 && above.every(({ change }) => foreign.has(change)))
    return done(commits.slice(0, first));
  const list = above
    .filter(({ change }) => foreign.has(change))
    .map(
      ({ id, title, writer: by }) =>
        `  ${id} ${title} (${by === "" ? "writer unknown" : by})`,
    );
  return refuse(
    "OthersUnpushed",
    `another checkout stands on these too:\n${list.join("\n")}\nThey leave from there, or your own go below them: jj rebase -r <yours> --insert-after ${REMOTE} --insert-before ${above[0]?.id ?? ""}`,
  );
}

async function rebaseOnRemote(
  root: string,
): Promise<Outcome<void, "DoesNotFit">> {
  const behind = await commitId(root, `${BASE} ~ ::@-`);
  if (behind === "") return done(undefined);
  await jj(root, ["rebase", "-b", "@", "-d", REMOTE]);
  const operation = (
    await jj(root, ["op", "log", "--no-graph", "-n", "1", "-T", "id.short()"])
  ).trim();
  const conflicts = await jj(root, [
    "log",
    "--no-graph",
    "-r",
    `conflicts() & ${REMOTE}..@`,
    "-T",
    'commit_id.short() ++ " " ++ description.first_line() ++ "\\n"',
  ]);
  if (conflicts === "") return done(undefined);
  // A conflict marker in this checkout would be live in every hook that reads it.
  await jj(root, ["op", "revert", operation]);
  return refuse(
    "DoesNotFit",
    `conflicts with ${REMOTE}, so the rebase was taken back:\n${conflicts}Resolve it in a workspace: jj rebase -b @ -d ${REMOTE}`,
  );
}

/** The operations of this store, newest first. */
async function operations(
  root: string,
): Promise<{ id: string; title: string }[]> {
  const listed = await jj(root, [
    "op",
    "log",
    "--no-graph",
    "-n",
    "50",
    "-T",
    'id ++ " " ++ description.first_line() ++ "\\n"',
  ]);
  return listed
    .trim()
    .split("\n")
    .map((line) => ({ id: line.slice(0, line.indexOf(" ")), title: line }));
}

/** Moves the remote alpha to `target` with jj; returns what the remote said against it. */
async function jjPush(root: string, target: string): Promise<string> {
  // jj git push replaces what jj last saw on the remote. The workspaces of one store share that sight and the bookmark alpha, so a
  // push that ended during our check would be overwritten. Both are therefore taken at one operation, in which alpha@origin is
  // below the target: whoever pushes later has moved the remote away from what this push expects, and the remote refuses it.
  const seen = (await operations(root))[0]?.id ?? "@";
  const below = await jj(root, [
    "--at-op",
    seen,
    "log",
    "--no-graph",
    "-T",
    "commit_id",
    "-r",
    `${BASE} & ::${target}`,
  ]);
  if (below !== "") {
    await jj(root, [
      "--at-op",
      seen,
      "bookmark",
      "set",
      BRANCH,
      "-r",
      target,
      "--allow-backwards",
    ]);
    const moved = (await operations(root)).find(
      ({ title }) =>
        title.includes(`bookmark ${BRANCH}`) && title.includes(target),
    );
    if (moved === undefined) return `jj kept no operation that moves ${BRANCH}`;
    const pushed = await inTurn(root, () =>
      $`jj --at-op ${moved.id} git push --remote origin --bookmark ${BRANCH}`
        .cwd(root)
        .nothrow()
        .quiet(),
    );
    return pushed.stderr.toString().trim();
  }
  return "";
}

async function publish(
  root: string,
  target: string,
  own: () => Promise<boolean>,
): Promise<Outcome<void, "CameSecond" | "RemoteRefused">> {
  const refused = (await own())
    ? `push:publish did not put ${target.slice(0, 12)} on ${REMOTE}`
    : await jjPush(root, target);
  // A fetch that fails for another reason than the race is not told: what is here then decides, as below.
  await jj(root, ["git", "fetch", "--remote", "origin"]).catch(() => "");
  if ((await commitId(root, `present(${REMOTE})`)) === "")
    return refuse("RemoteRefused", refused);
  // Whatever others did to it meanwhile, the bookmark here follows the remote.
  await jj(root, [
    "bookmark",
    "set",
    BRANCH,
    "-r",
    REMOTE,
    "--allow-backwards",
  ]);
  // The remote decides: a colocated checkout can fail to refresh after the push went through.
  if ((await commitId(root, `${target} & ::${REMOTE}`)) !== "")
    return done(undefined);
  const now = await commitId(root, REMOTE);
  return (await commitId(root, `${REMOTE} & ::${target}`)) === ""
    ? refuse("CameSecond", `${REMOTE} moved to ${now.slice(0, 12)}`)
    : refuse("RemoteRefused", refused);
}

const temporary = new Set<string>();

/** Removes `folder` when its user is done, and also when the program is told to stop: mise stops the others when one task fails. */
function removedAtTheEnd(folder: string): () => Promise<void> {
  if (temporary.size === 0)
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        for (const left of temporary)
          rmSync(left, { recursive: true, force: true });
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
  temporary.add(folder);
  return async () => {
    await rm(folder, { recursive: true, force: true });
    temporary.delete(folder);
  };
}

/** The state folder, below which the passed records and the trees stand: $XDG_STATE_HOME, or ~/.local/state. */
const stateHome = (): string =>
  process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local/state");

/** Where checkoutOf makes its trees. Not the temporary folder: any program can fill that, and every program reads the listing of its folders when it starts. */
const treesFolder = (): string => join(stateHome(), "publishing", "trees");

/** A tree this old was left by a push that was killed, since nothing removes it then. */
const STALE_MS = 24 * 60 * 60 * 1000;

/** Removes the trees that killed pushes left in `folder`, each with its jj workspace; the workspace is named as its folder. */
async function removeStaleTrees(folder: string): Promise<void> {
  for (const name of await readdir(folder)) {
    if (!CHECKOUT.test(name)) continue;
    const scratch = join(folder, name);
    const info = await stat(scratch).catch(() => null);
    if (
      info === null ||
      Temporal.Now.instant().epochMilliseconds - info.mtimeMs < STALE_MS
    )
      continue;
    const tree = join(scratch, "tree");
    // Forgotten from inside the tree, so that the store it belongs to is the one that forgets it, whichever repository made it.
    if (existsSync(tree))
      await inTurn(tree, () =>
        $`jj workspace forget ${name}`.cwd(tree).nothrow().quiet(),
      );
    await rm(scratch, { recursive: true, force: true });
  }
}

/** A checkout of its own that holds one revision and nothing else; it goes when its user is done. */
async function checkoutOf(
  root: string,
  revision: string,
  without: string[] = [],
) {
  const trees = treesFolder();
  await mkdir(trees, { recursive: true });
  await removeStaleTrees(trees);
  const id = crypto.randomUUID().slice(0, 8);
  const scratch = join(await realpath(trees), `push-${id}`);
  await mkdir(scratch);
  const remove = removedAtTheEnd(scratch);
  const tree = join(scratch, "tree");
  const name = `push-${id}`;
  const add = ["workspace", "add", "--name", name, "-r", revision, tree];
  if (without.length === 0) await jj(root, add);
  else {
    const paths = await jj(root, [
      "file",
      "list",
      "-r",
      revision,
      "-T",
      'path ++ "\\0"',
    ]);
    const top = new Set(
      paths
        .split("\0")
        .filter((path) => path !== "")
        .map((path) => path.split("/")[0] ?? path),
    );
    await jj(root, [...add, "--sparse-patterns", "empty"]);
    await jj(tree, [
      "sparse",
      "set",
      ...[...top]
        .filter((folder) => !without.includes(folder))
        .map((folder) => `--add=${folder}`),
    ]);
  }
  return {
    tree,
    [Symbol.asyncDispose]: async () => {
      await inTurn(root, () =>
        $`jj workspace forget ${name}`.cwd(root).nothrow().quiet(),
      );
      await remove();
    },
  };
}

/** The top folders that the revision's mise.toml keeps out of the checkout of a push. */
async function leftOut(root: string, revision: string): Promise<string[]> {
  const settings = await inTurn(root, () =>
    $`jj file show -r ${revision} ${exactly(["mise.toml"])}`
      .cwd(root)
      .nothrow()
      .quiet(),
  );
  if (settings.exitCode !== 0) return [];
  const { vars }: { vars?: { push_leaves_out?: string } } = Bun.TOML.parse(
    settings.stdout.toString(),
  );
  return (vars?.push_leaves_out ?? "").split(/\s+/u).filter(Boolean);
}

/** Brings the newest alpha here. A remote that holds nothing yet is fine: the first push makes its alpha. */
async function fetchShared(
  root: string,
): Promise<Outcome<void, "NoRemote" | "NoSharedBranch">> {
  const remotes = await jj(root, ["git", "remote", "list"]);
  if (!/^origin /mu.test(remotes))
    return refuse(
      "NoRemote",
      `there is no remote named origin. Make an empty one and push again:
  gh repo create <owner>/${basename(root)} --private
  jj git remote add origin https://github.com/<owner>/${basename(root)}.git`,
    );
  await jj(root, ["git", "fetch", "--remote", "origin"]);
  if ((await commitId(root, `present(${REMOTE})`)) !== "")
    return done(undefined);
  const others = await jj(root, [
    "bookmark",
    "list",
    "--remote",
    "origin",
    "-T",
    'if(remote, name ++ "\\n")',
  ]);
  if (others === "") return done(undefined);
  return refuse(
    "NoSharedBranch",
    `origin has no ${BRANCH}, but holds ${others.trim().split("\n").join(", ")}: is it the right repository? ${remotes.trim()}`,
  );
}

async function attempt(
  root: string,
  steps: Steps,
): Promise<Outcome<string | undefined, Refusal>> {
  const shared = await fetchShared(root);
  if (!shared.ok) return shared;
  const commits = await commitsIn(root, `${BASE}..@-`);
  if (commits.length === 0) return done(undefined);
  if (
    (await commitId(root, `present(${REMOTE}) ~ root()`)) !== "" &&
    (await commitId(root, `fork_point(${REMOTE} | @-) ~ root()`)) === ""
  )
    return refuse(
      "UnrelatedHistory",
      `${REMOTE} shares no commit with this repository. Either origin is another repository, or someone published first from a separate start: clone origin and bring your changes there`,
    );
  const own = await leaving(root, commits);
  if (!own.ok) return own;
  const top = own.value.at(-1)?.change ?? "@-";
  const fits = await rebaseOnRemote(root);
  if (!fits.ok) return fits;
  if (own.value.length < commits.length)
    say(`${commits.length - own.value.length} commit(s) of others stay here`);
  // A release belongs to the push that made it; one that did not happen leaves none behind.
  let unpublished = "none()";
  await using _release = {
    [Symbol.asyncDispose]: async () => {
      await inTurn(root, () =>
        $`jj abandon ${unpublished}`.cwd(root).nothrow().quiet(),
      );
    },
  };
  const without = await leftOut(root, top);
  if (without.length > 0) say(`no check sees ${without.join(", ")}`);
  await using checkout = await checkoutOf(root, top, without);
  const { tree } = checkout;
  const released = await steps.release(tree);
  if (!released.ok) return released;
  const title = released.value;
  const changed = await changedFiles(tree, ["-r", "@"]);
  if (changed.length > 0 !== (title !== ""))
    return refuse(
      "ReleaseRefused",
      title === ""
        ? `push:release changed ${changed.map(({ to }) => to).join(", ")} without a title`
        : `push:release changed nothing for "${title}"`,
    );
  if (title !== "") await jj(tree, ["describe", "-m", title]);
  // Fixed before the check: what a check writes into its checkout never leaves.
  const target = await commitId(tree, title === "" ? "@-" : "@");
  if (title !== "") unpublished = target;
  if (!(await steps.check(tree)))
    return refuse("TreeRefused", "the checks refused this tree");
  const before = await commitId(root, BASE);
  const published = await publish(
    root,
    target,
    async () => (await steps.publish?.(tree, target)) ?? false,
  );
  if (!published.ok) return published;
  unpublished = "none()";
  for (const left of await commitsIn(root, `${before}..${target}`))
    say(`published ${left.id} ${left.title}`);
  // What stays here now rests on what was published.
  if (title !== "") await jj(root, ["rebase", "-b", "@", "-d", REMOTE]);
  return done(target);
}

/** Publishes the commits below @ of the checkout at `root`; returns the commit now on alpha, if any was new. */
export async function push(
  root: string,
  steps: Steps,
  writer = writerId(),
): Promise<Outcome<string | undefined, Refusal>> {
  const place = ownPlace(root, writer);
  if (!place.ok) return place;
  for (let left = ATTEMPTS; ; left -= 1) {
    const result = await attempt(root, steps);
    if (result.ok || result.tag !== "CameSecond" || left <= 1) return result;
    say(`${result.message}; again on top of it`);
  }
}

/** mise in a checkout of the repository's own commits, which nobody has trusted by hand and where no agent will read a skill. */
const inTree = (tree: string) => ({
  ...process.env,
  MISE_TRUSTED_CONFIG_PATHS: tree,
  MISE_SKILLS_FETCH: "false",
});

const GATE = /^(?:commit|push|check|lint|fmt:check)(?::|$)/u;

/** What mise.toml declares, or nothing when there is none. */
type Config = {
  tools?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  skills?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  task_config?: { includes?: string[] };
};
async function configOf(path: string): Promise<Config> {
  const file = Bun.file(path);
  return (await file.exists()) ? Bun.TOML.parse(await file.text()) : {};
}

/** How a repository names the shared tasks: once, by a whole commit, so that nothing changes until it says so. */
const DOTFILES = "https://github.com/fuyutarow/dotfiles.git";
const BY_COMMIT =
  /^git::https:\/\/github\.com\/fuyutarow\/dotfiles\.git\/\/(standard-presets\/(?:publishing\/tasks\.toml|for-typescript))\?ref=([0-9a-f]{40})$/u;
/** Without a commit: the folder in the repository itself, as in dotfiles. */
const IN_TREE = "standard-presets/for-typescript";

type TaskFile = { name: string; path: string; gates: string[] };
async function readTasks(folder: string, name: string): Promise<TaskFile> {
  const path = await realpath(join(folder, name));
  const tasks = Bun.TOML.parse(await Bun.file(path).text());
  return {
    name: `the shared ${name}`,
    path,
    gates: Object.keys(tasks).filter((task) => GATE.test(task)),
  };
}

const field = (task: string, name: string): string =>
  new RegExp(`^ {4}"${name}": "(.*)",?$`, "mu").exec(task)?.[1] ?? "";

/** The file that defines each task here. Text that is not as expected leaves tasks out, and a gate that is left out is refused. */
async function taskSources(tree: string): Promise<Map<string, string>> {
  const listed = await $`mise tasks ls --json --hidden`
    .cwd(tree)
    .env(inTree(tree))
    .quiet()
    .text();
  return new Map(
    listed
      .split("\n  }")
      .map((task) => [field(task, "name"), field(task, "source")]),
  );
}

async function givesReason(file: string, task: string): Promise<boolean> {
  const mark = `# replaces ${task} -- `;
  return (await Bun.file(file).text())
    .split("\n")
    .some((line) => line.startsWith(mark) && line.trim().length > mark.length);
}

/**
 * The shared gates that this tree does not run as they are: replaced by a task of its own without a line
 * `# replaces <task> -- <reason>` in the file that replaces it. Asked before any task runs, so that no replaced task can answer.
 */
async function replacedGates(
  tree: string,
  files: TaskFile[],
  sources: Map<string, string>,
): Promise<string[]> {
  const paths = new Set(files.map(({ path }) => path));
  const judged = await Promise.all(
    files.flatMap(({ name, gates }) =>
      gates.map(async (gate) => {
        const source = sources.get(gate) ?? "";
        if (source === "")
          return [`${gate}: mise finds no such task, but ${name} has it`];
        if (paths.has(await realpath(source))) return [];
        if (await givesReason(source, gate)) return [];
        return [
          `${gate}: ${relative(tree, source)} replaces the task of ${name}; remove it, or write beside it: # replaces ${gate} -- <reason>`,
        ];
      }),
    ),
  );
  return judged.flat();
}

/** What mise says of a declared tool or skill that is not locked. */
async function unlocked(tree: string): Promise<string[]> {
  const asked = await $`mise lock --check`
    .cwd(tree)
    .env(inTree(tree))
    .nothrow()
    .quiet();
  return asked.exitCode === 0
    ? []
    : ["mise.lock lacks what is declared", asked.stderr.toString().trim()];
}

/** Files of the older form, in which each repository held copies. mise still reads some of them, and nobody would look there. */
const LEFT_BY_COPIES = [
  ".publishing",
  ".oxlint/SHA256SUMS",
  ".config/mise/conf.d/publishing.toml",
  ".mise/conf.d/typescript.toml",
];

/** What is the same in every repository but stands in its mise.toml, since mise reads tools and settings only there. */
async function sharedValues(
  folder: string,
): Promise<{ key: string; table: "tools" | "settings"; value: unknown }[]> {
  const wanted = await configOf(join(folder, "publishing/tools.toml"));
  return (["tools", "settings"] as const).flatMap((table) =>
    Object.entries(wanted[table] ?? {}).map(([key, value]) => ({
      key,
      table,
      value,
    })),
  );
}

/** What this tree has otherwise than every repository. */
async function notShared(
  tree: string,
  shared: string,
  linked: boolean,
): Promise<string[]> {
  const own = await configOf(join(tree, "mise.toml"));
  const differ = (await sharedValues(shared))
    .filter(
      ({ table, key, value }) => !Bun.deepEquals(own[table]?.[key], value),
    )
    .map(
      ({ table, key, value }) =>
        `[${table}] ${key} is the same in every repository: write ${JSON.stringify(value)} in mise.toml and run mise lock`,
    );
  const left = await Promise.all(
    LEFT_BY_COPIES.map(async (name) =>
      (await $`test -e ${join(tree, name)}`.nothrow().quiet()).exitCode === 0
        ? [`${name} is left from a copy: delete it`]
        : [],
    ),
  );
  const ignored = Bun.file(join(tree, ".gitignore"));
  const lines = (await ignored.exists()) ? await ignored.text() : "";
  return [
    ...differ,
    ...left.flat(),
    ...(linked && !/^\/?\.oxlint$/mu.test(lines)
      ? [".gitignore: name /.oxlint, a link that a task makes"]
      : []),
    ...(linked && (await recordedLink(tree))
      ? [
          `${LINK} is recorded, a link into this machine: run mise run link:level and commit its removal`,
        ]
      : []),
  ];
}

/** The folder of the shared files, seen from a file in it: in mise's cache of a commit, or in the repository itself. */
const SHARED_FOLDER =
  /^.*\/standard-presets(?=\/(?:for-typescript|publishing|typescript)\/)/u;
const CACHED = /^.*\/remote-git-tasks-cache\/[^/]+\/standard-presets(?=\/)/u;

/** The shared files that the checks and the tasks read. */
const needed = (typescript: boolean): string[] => [
  "publishing/publish.ts",
  "publishing/suite.ts",
  "publishing/tasks.toml",
  "publishing/tools.toml",
  ...(typescript
    ? [
        "house-plugin.js",
        "house.oxlintrc.json",
        "tasks.toml",
        "tsconfig.json",
      ].map((name) => `typescript/${name}`)
    : []),
];

/**
 * Why this tree may not leave, as far as it shows before any task runs in it; empty when nothing speaks against it. Whoever pushes or
 * checks asks this one function and asks it first: mise run installs what is missing and writes it into mise.lock, and after it nothing is.
 */
export async function refusalsBeforeTasks(tree: string): Promise<string[]> {
  const { task_config } = await configOf(join(tree, "mise.toml"));
  const named = (task_config?.includes ?? []).filter((include) =>
    /(?:^|\/)standard-presets\//u.test(include),
  );
  if (named.length === 0) return [];
  const [include = "", ...more] = named;
  const byCommit = BY_COMMIT.test(include);
  if (more.length > 0 || !(byCommit || include === IN_TREE))
    return [
      `mise.toml: name the shared tasks once, by a whole commit id, not as ${named.join(" and ")}`,
    ];
  const sources = await taskSources(tree);
  const folder = byCommit ? CACHED : SHARED_FOLDER;
  const shared =
    sources
      .values()
      .map((source) => folder.exec(source)?.[0] ?? "")
      .find((path) => path !== "") ?? "";
  if (shared === "")
    return [
      `mise reads no task from ${include}; [settings] experimental = true lets it`,
    ];
  const typescript = include.includes(IN_TREE);
  // mise deletes single files from its cache that nobody read for 30 days, and does not notice. A check without its list passes.
  const present = await Promise.all(
    needed(typescript).map(async (name) => ({
      name,
      there: await Bun.file(join(shared, name)).exists(),
    })),
  );
  const gone = present.filter(({ there }) => !there).map(({ name }) => name);
  if (gone.length > 0)
    return [
      `${gone.join(", ")}: gone from the cache of mise, which drops what nobody read for 30 days; run mise cache clear, then this again`,
    ];
  const files = [
    "publishing/tasks.toml",
    ...(typescript ? ["typescript/tasks.toml"] : []),
  ];
  return [
    ...(await replacedGates(
      tree,
      await Promise.all(files.map((name) => readTasks(shared, name))),
      sources,
    )),
    ...(await notShared(tree, shared, byCommit && typescript)),
    ...(await unlocked(tree)),
  ];
}

/** Whether the tree defines this task; one that is left out silently would be worse than a refusal. */
async function defines(tree: string, task: string): Promise<boolean> {
  const names = await $`mise tasks ls --hidden --no-header`
    .cwd(tree)
    .env(inTree(tree))
    .quiet()
    .text();
  return names.split("\n").some((line) => line.split(/\s/u)[0] === task);
}

/** One file per content, shared by every checkout of this machine. */
const recordOf = (content: string): string =>
  join(stateHome(), "publishing/passed", content);

/** What this repository asks of a content before it leaves, in place of push:check. */
const requiredBy = async (tree: string): Promise<unknown> =>
  (await configOf(join(tree, "mise.toml"))).vars?.["push_requires"];

/** The repository's own tasks, in a checkout that holds nothing but the tree that leaves. */
const declared: Steps = {
  release: async (tree) => {
    const refusals = await refusalsBeforeTasks(tree);
    if (refusals.length > 0) return refuse("TreeRefused", refusals.join("\n"));
    if (!(await defines(tree, "push:release"))) return done("");
    const run = await $`mise run --quiet push:release`
      .cwd(tree)
      .env(inTree(tree))
      .nothrow()
      .quiet();
    return run.exitCode === 0
      ? done(run.stdout.toString().trim())
      : refuse("ReleaseRefused", run.stderr.toString().trim());
  },
  check: async (tree) => {
    const required = await requiredBy(tree);
    if (required === "check") {
      const passed = Bun.file(recordOf(await contentOf(tree, "@")));
      return (await passed.exists()) || (await check(tree, inTree(tree))) === 0;
    }
    if (required !== undefined) {
      process.stderr.write(
        `push: [vars] push_requires is ${JSON.stringify(required)}; it can only be "check"\n`,
      );
      return false;
    }
    const run = await $`mise run push:check`
      .cwd(tree)
      .env(inTree(tree))
      .nothrow();
    return run.exitCode === 0;
  },
  publish: async (tree, target) => {
    if (!(await defines(tree, "push:publish"))) return false;
    await $`mise run push:publish ${target}`
      .cwd(tree)
      .env(inTree(tree))
      .nothrow();
    return true;
  },
};

/** What a revision holds: every path, type and content id. A new message keeps it, an edit does not. */
export async function contentOf(
  root: string,
  revision: string,
): Promise<string> {
  const listed = await jj(root, [
    "file",
    "list",
    "-r",
    revision,
    "-T",
    'json(path) ++ "\\t" ++ file_type ++ "\\t" ++ normal_value ++ "\\n"',
  ]);
  return new Bun.CryptoHasher("sha256").update(listed).digest("hex");
}

/** The tests of a JUnit report that failed and then passed. */
export const retriedIn = (report: string): string[] =>
  [...report.matchAll(/<testcase ([^>]*)>\s*<flakyFailure\b/gu)].map(
    ([, attributes = ""]) => {
      const of = (name: string): string =>
        attributes.match(new RegExp(`\\b${name}="([^"]*)"`, "u"))?.[1] ?? "";
      return `${of("file")}: ${of("name")}`;
    },
  );

/** The token of the machine lock that the check around this one holds; see machineLock. */
const LOCK_TOKEN = "CHECK_LOCK_TOKEN";
const LOCK_POLL_MS = 200;

/** Who holds the lock, from the lines of the lock file: the token, since when, and the repository. */
async function holderOf(file: string) {
  const [token = "", since = "", ...repository] = (
    await readFile(file, "utf8")
  ).split("\n");
  return { token, since, repository: repository.join("\n") };
}

/**
 * One whole check runs on this machine at a time: one already uses the whole machine. The lock is that of flocked. A check that runs
 * inside the check that holds it does not wait for it: it knows the holder's token from its environment.
 */
async function machineLock(repository: string) {
  const file = join(stateHome(), "publishing", "check.lock");
  await mkdir(dirname(file), { recursive: true });
  let inherited = "";
  const lock = await flocked(file, LOCK_POLL_MS, async () => {
    const holder = await holderOf(file);
    if (holder.token !== "" && holder.token === process.env[LOCK_TOKEN]) {
      inherited = holder.token;
      return false;
    }
    const whose =
      holder.repository === "" ? "an unknown repository" : holder.repository;
    const since = holder.since === "" ? "an unknown time" : holder.since;
    process.stdout.write(
      `check: waiting for the check of ${whose}, running since ${since}\n`,
    );
    return true;
  });
  if (lock === null)
    return {
      waited: false,
      token: inherited,
      [Symbol.asyncDispose]: async () => {},
    };
  const token = crypto.randomUUID();
  const since = Temporal.Now.instant().toString({ smallestUnit: "second" });
  await writeFile(file, `${token}\n${since}\n${repository}`);
  if (lock.waited) process.stdout.write("check: the turn has come\n");
  return {
    waited: lock.waited,
    token,
    [Symbol.asyncDispose]: lock[Symbol.asyncDispose],
  };
}

/** Runs everything on this checkout and records its content when that passed and is still the same. */
async function check(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  await forgetLink(root);
  const refused = async (): Promise<boolean> => {
    const refusals = await refusalsBeforeTasks(root);
    if (refusals.length === 0) return false;
    process.stderr.write(`check: ${refusals.join("\n")}\n`);
    return true;
  };
  if (await refused()) return 1;
  // The repository that was asked for, not the temporary tree that may be checked.
  const repository = await jj(process.cwd(), ["root"]).then(
    (text) => text.trim(),
    () => process.cwd(),
  );
  await using lock = await machineLock(repository);
  // The files here may have changed during a wait.
  if (lock.waited && (await refused())) return 1;
  const before = await contentOf(root, "@");
  if (lock.waited && (await Bun.file(recordOf(before)).exists())) {
    process.stdout.write(
      `check: content ${before.slice(0, 12)} passed meanwhile, so it is not run again\n`,
    );
    return 0;
  }
  const scratch = await mkdtemp(join(tmpdir(), "check-"));
  const report = join(scratch, "report.xml");
  await using _report = {
    [Symbol.asyncDispose]: removedAtTheEnd(scratch),
  };
  const run = await $`mise run check:parts`
    .cwd(root)
    .env({ ...env, CHECK_REPORT: report, [LOCK_TOKEN]: lock.token })
    .nothrow();
  if (run.exitCode !== 0) return 1;
  if ((await contentOf(root, "@")) !== before) {
    process.stderr.write(
      "check: passed, but files changed while it ran, so nothing is recorded; run it again\n",
    );
    return 1;
  }
  // Content alone does not say it passes elsewhere: another machine has other versions of the tools.
  const jjVersion = (await jj(root, ["--version"])).trim();
  const where = `${hostname()} (${process.platform} ${process.arch}, Bun ${Bun.version}, ${jjVersion})`;
  const written = Bun.file(report);
  const retried = (await written.exists())
    ? retriedIn(await written.text())
    : [];
  const again = retried.map((name) => `  only on a second try: ${name}\n`);
  await Bun.write(
    recordOf(before),
    `passed on ${where} at ${Temporal.Now.instant().toString({ smallestUnit: "second" })}\n${again.join("")}`,
  );
  process.stdout.write(
    `check: content ${before.slice(0, 12)} passed\n${again.join("")}`,
  );
  return 0;
}

/** Longer than this, a push makes people wait for more than types, lint and format. */
const PUSH_CHECK_SECONDS_EXPECTED = 60;

/** What the checks of a push cost the person who waited, with the installation of dependencies. */
export function waitedFor(seconds: number): string {
  const took = `push:check took ${Math.round(seconds)} s`;
  return seconds <= PUSH_CHECK_SECONDS_EXPECTED
    ? took
    : `${took}, more than ${PUSH_CHECK_SECONDS_EXPECTED} s: take the tests out of it and put them in the check before a release or a deploy`;
}

/**
 * Fetches and links the agent skills that mise.toml declares. They help an agent and no check reads them, so a maker's repository that
 * cannot be reached is told and stops nobody.
 */
async function skills(): Promise<number> {
  const { skills: wanted = {} } = await configOf(
    join(process.cwd(), "mise.toml"),
  );
  if (
    Object.keys(wanted).length === 0 ||
    process.env["MISE_SKILLS_FETCH"] === "false"
  )
    return 0;
  const linked = await $`mise install && mise skills sync`.nothrow();
  if (linked.exitCode !== 0)
    process.stderr.write(
      "setup: some agent skills are missing, as said above; no check needs them\n",
    );
  return 0;
}

/**
 * Names the newest published dotfiles in mise.toml, and writes the values that every repository has alike. It fetches dotfiles itself,
 * so it needs no checkout of it.
 */
async function raise(): Promise<number> {
  const path = join(process.cwd(), "mise.toml");
  const file = Bun.file(path);
  const { task_config } = await configOf(path);
  const [include = "", , before = ""] =
    task_config?.includes
      ?.map((named) => BY_COMMIT.exec(named))
      .find((found) => found !== null) ?? [];
  if (include === "") {
    process.stderr.write("raise: mise.toml names no commit of dotfiles\n");
    return 1;
  }
  const scratch = await mkdtemp(join(tmpdir(), "raise-"));
  await using _scratch = { [Symbol.asyncDispose]: removedAtTheEnd(scratch) };
  const cloned =
    await $`git clone --quiet --depth 1 --branch ${BRANCH} ${DOTFILES} ${scratch}`.nothrow();
  if (cloned.exitCode !== 0) {
    process.stderr.write(
      "raise: dotfiles cannot be fetched; nothing changed\n",
    );
    return 1;
  }
  const ref = (await $`git -C ${scratch} rev-parse HEAD`.text()).trim();
  if (ref === before) {
    process.stdout.write(`raise: ${ref.slice(0, 12)} is the newest dotfiles\n`);
    return 0;
  }
  await Bun.write(
    file,
    (await file.text()).replace(include, include.replace(before, ref)),
  );
  const own = await configOf(path);
  const values = await sharedValues(join(scratch, "standard-presets"));
  for (const { table, key, value } of values)
    if (!Bun.deepEquals(own[table]?.[key], value))
      await $`mise config set --file mise.toml ${`${table}.${key}`} ${String(value)}`;
  await $`mise lock`;
  process.stdout.write(
    `raise: mise.toml names dotfiles ${ref.slice(0, 12)} in place of ${before.slice(0, 12)}; mise run check judges it\n`,
  );
  return 0;
}

/** How anyone starts with a repository when the machine has only curl. */
const startOf = (owner: string, name: string): string =>
  [
    'command -v mise || { curl -fsSL https://mise.run | sh; export PATH="$HOME/.local/bin:$PATH"; }',
    `mise bootstrap --from https://github.com/${owner}/${name}.git --from-dir ~/Workspace/${name} --only task`,
  ].join("\n");

const GITHUB = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\s|$)/u;

/** What is wrong with the first code block of the README, or "". */
export function startRefusal(readme: string, origin: string): string {
  const block = /^`{3}\w*\n([\s\S]*?)\n`{3}$/mu.exec(readme)?.[1] ?? "";
  // Without a remote on GitHub, as in a test, the block itself says whose it is.
  const [, owner = "<owner>", name = "<name>"] =
    GITHUB.exec(origin) ?? GITHUB.exec(block) ?? [];
  const wanted = startOf(owner, name);
  return block === wanted
    ? ""
    : `the first code block of README.md must be:\n${wanted}`;
}

const NOT_READY =
  "this clone is no jj repository yet; make it ready with: mise run bootstrap";

const USAGE = `usage:
  publish.ts commit (-m <message> | -F <file>) -- <path>...
  publish.ts push
  publish.ts check [<revision>]
  publish.ts link
  publish.ts skills
  publish.ts raise
  publish.ts start
  publish.ts require <revision>`;

const usage = (problem: string): number => {
  process.stderr.write(`${problem}\n${USAGE}\n`);
  return 2;
};

async function main(argv: string[]): Promise<number> {
  const parsed = await Promise.try(() =>
    parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        message: { type: "string", short: "m" },
        file: { type: "string", short: "F" },
        help: { type: "boolean", short: "h" },
      },
    }),
  ).catch(String);
  if (typeof parsed === "string") return usage(parsed);
  const [action, ...paths] = parsed.positionals;
  const { message, file, help } = parsed.values;
  if (help === true) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (
    (action === "commit" || action === "push") &&
    (await inTurn(process.cwd(), () => $`jj root`.nothrow().quiet()))
      .exitCode !== 0
  ) {
    process.stderr.write(`${action}: ${NOT_READY}\n`);
    return 1;
  }
  if (action === "commit") {
    const text =
      file === undefined ? (message ?? "") : await Bun.file(file).text();
    if (text.trim() === "") return usage("commit: no message");
    if (paths.length === 0) return usage("commit: name the files to record");
    const recorded = await commit(process.cwd(), text, paths);
    if (!recorded.ok) {
      process.stderr.write(`commit: ${recorded.message}\n`);
      return 1;
    }
    process.stdout.write(`${recorded.value}\n`);
    return 0;
  }
  if (action === "check" && paths.length <= 1) {
    const root = (await jj(process.cwd(), ["root"])).trim();
    const [revision] = paths;
    if (revision === undefined) return check(root);
    await using checkout = await checkoutOf(root, revision);
    return await check(checkout.tree, inTree(checkout.tree));
  }
  if (action === "link" && paths.length === 0) {
    const shared = CACHED.exec(import.meta.path)?.[0];
    if (shared === undefined) return 0;
    const linked =
      await $`ln -sfn ${join(shared, "typescript")} ${LINK}`.nothrow();
    await forgetLink(process.cwd());
    return linked.exitCode;
  }
  if (action === "skills" && paths.length === 0) return skills();
  if (action === "raise" && paths.length === 0) return raise();
  if (action === "start" && paths.length === 0) {
    const remotes = await inTurn(process.cwd(), () =>
      $`jj git remote list`.nothrow().quiet(),
    );
    const readme = Bun.file(join(process.cwd(), "README.md"));
    const refusal = startRefusal(
      (await readme.exists()) ? await readme.text() : "",
      /^origin .*$/mu.exec(remotes.stdout.toString())?.[0] ?? "",
    );
    if (refusal === "") return 0;
    process.stderr.write(`start: ${refusal}\n`);
    return 1;
  }
  if (action === "require" && paths.length === 1) {
    const [revision = ""] = paths;
    const content = await contentOf(process.cwd(), revision);
    const record = Bun.file(recordOf(content));
    if (await record.exists()) {
      process.stdout.write(await record.text());
      return 0;
    }
    process.stderr.write(
      `require: the content of ${revision} has not passed: run \`mise run check\` on it\n`,
    );
    return 1;
  }
  if (action !== "push") return usage(`unknown action ${action ?? "(none)"}`);
  if (paths.length > 0 || message !== undefined || file !== undefined)
    return usage("push takes no arguments");
  const root = (await jj(process.cwd(), ["root"])).trim();
  // The whole check takes what it takes; only push:check is held to a time.
  const isQuick = (await requiredBy(root)) === undefined;
  let seconds = 0;
  const result = await push(root, {
    ...declared,
    check: async (tree) => {
      const started = performance.now();
      const passed = await declared.check(tree);
      seconds += (performance.now() - started) / 1000;
      return passed;
    },
  });
  if (!result.ok) {
    process.stderr.write(
      `push: ${result.tag}: ${result.message}${result.tag === "CameSecond" ? "; nothing is lost, your commits are still here: push again" : ""}\n`,
    );
    if (isQuick && seconds > 0) say(waitedFor(seconds));
    return 1;
  }
  const asked = isQuick ? "push:check" : "the whole check";
  say(
    result.value === undefined
      ? "nothing to push"
      : `${BRANCH} is ${result.value.slice(0, 12)}, after ${asked}`,
  );
  if (isQuick && seconds > 0) say(waitedFor(seconds));
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
