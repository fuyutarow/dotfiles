// `mise run preset`: put a language's shared configuration into a repository, or show how its copy differs.
// Consumer: a person or an agent setting up or updating a repository; `stale` runs after every pull here (the task preset:stale).
// Exit: 0 done or equal; 1 differs, or for `stale` a repository has an old copy on its alpha; 2 usage.
import {
  exists,
  fileFailure,
  type FileUnusable,
  isLink,
} from "@dotfiles/shared/src/files.ts";
import { createHash } from "node:crypto";
import { mkdir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cli } from "cleye";
import { ending } from "@dotfiles/shared/src/program.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { discoverPresets, type Preset } from "#src/manifests.ts";

const CONTRACT = join(
  REPO_ROOT,
  "agents/skills/wiring-mise-tasks/scripts/mise-contract.ts",
);

/** The command names no preset, or no directory to act on. */
class RequestRefused extends TaggedError("RequestRefused")<{
  message: string;
}> {}

/** Writing there would change a file outside the repository. */
class DestinationIsLink extends TaggedError("DestinationIsLink")<{
  path: string;
  message: string;
}> {}

type Copy = { path: string; content: string; createOnly: boolean };

const Dependencies = z.record(z.string(), z.string()).optional();
const Packages = z.looseObject({
  dependencies: Dependencies,
  devDependencies: Dependencies,
});

/** A template's package.json with "*" replaced by the version dotfiles itself runs, so no second list goes stale. */
async function pinned(content: string): Promise<string> {
  const own = jsonOf(Packages).safeParse(
    await Bun.file(join(REPO_ROOT, "package.json")).text(),
  );
  const versions = own.success
    ? { ...own.data.dependencies, ...own.data.devDependencies }
    : {};
  return content.replaceAll(/"([^"]+)": "\*"/gu, (whole, name: string) =>
    versions[name] === undefined ? whole : `"${name}": "${versions[name]}"`,
  );
}

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

async function copies(preset: Preset): Promise<Copy[]> {
  const files = await Promise.all(
    preset.files.map(async (file) => ({
      path: file.destination,
      content: await (file.source === "package.json"
        ? Bun.file(join(preset.directory, file.source)).text().then(pinned)
        : Bun.file(join(preset.directory, file.source)).text()),
      createOnly: file.createOnly ?? false,
    })),
  );
  if (preset.checksums === undefined) return files;
  const sums = files
    .filter((file) => !file.createOnly)
    .map(
      ({ path, content }) =>
        `${createHash("sha256").update(content).digest("hex")}  ${path}\n`,
    );
  return [
    ...files,
    { path: preset.checksums, content: sums.join(""), createOnly: false },
  ];
}

const current = async (path: string): Promise<string | undefined> =>
  (await Bun.file(path).exists()) ? Bun.file(path).text() : undefined;

/** The first path from `target` down to `path` that is a symlink. */
async function linkOnTheWay(
  target: string,
  path: string,
): Promise<Result<string | undefined, FileUnusable>> {
  let at = target;
  for (const part of ["", ...path.split("/")]) {
    at = join(at, part);
    const linked = await isLink(at);
    if (linked.isErr()) return Result.err(linked.error);
    if (linked.value) return Result.ok(at);
  }
  return Result.ok(undefined);
}

/** The folder of a preset's own files, when the repository's formatter would rewrite them. */
async function formattedFolder(
  target: string,
  preset: Preset,
): Promise<string | undefined> {
  if (preset.checksums === undefined) return undefined;
  const folder = dirname(preset.checksums);
  const ignores = await Promise.all(
    [".prettierignore", ".oxfmtrc.json"].map((name) =>
      current(join(target, name)),
    ),
  );
  return ignores.some((text) => text?.includes(folder) === true)
    ? undefined
    : folder;
}

/** What a repository that takes the copies must hold itself, and does not yet. */
async function toDo(target: string, preset: Preset): Promise<string[]> {
  const brings = (path: string): boolean =>
    preset.files.some((file) => file.destination === path);
  const ignored = (await current(join(target, ".gitignore"))) ?? "";
  const links = brings(".mise/mise.lock")
    ? ["/.agents/skills/", "/.claude/skills/"].filter(
        (folder) => !ignored.split("\n").includes(folder),
      )
    : [];
  return [
    ...(links.length === 0
      ? []
      : [
          `put ${links.join(" and ")} into .gitignore: setup links the agent skills there`,
        ]),
    ...(brings(".config/mise/mise.lock") &&
    (await current(join(target, "mise.lock"))) === undefined
      ? ["run mise lock and commit mise.lock: lint:lock compares with it"]
      : []),
  ];
}

async function apply(
  target: string,
  files: Copy[],
  again: boolean,
): Promise<Result<void, DestinationIsLink | FileUnusable>> {
  for (const { path } of files) {
    const looked = await linkOnTheWay(target, path);
    if (looked.isErr()) return Result.err(looked.error);
    const link = looked.value;
    if (link !== undefined)
      return Result.err(
        new DestinationIsLink({
          path: link,
          message: `refusing to write through the symlink ${link}`,
        }),
      );
  }
  for (const { path, content, createOnly } of files) {
    const destination = join(target, path);
    const before = await current(destination);
    if (before === content) continue;
    if (createOnly && (before !== undefined || again)) {
      say(
        before === undefined
          ? `left out ${path}: this repository moved or removed it`
          : `kept ${path}: this repository's own`,
      );
      continue;
    }
    await mkdir(dirname(destination), { recursive: true });
    await Bun.write(destination, content);
    say(`${before === undefined ? "wrote" : "updated"} ${path}`);
  }
  return Result.ok(undefined);
}

/** Prints a unified diff per owned file that differs; returns whether any did. */
async function differs(target: string, files: Copy[]): Promise<boolean> {
  let found = false;
  for (const { path, content } of files.filter((file) => !file.createOnly)) {
    const destination = join(target, path);
    const now = await current(destination);
    if (now === content) continue;
    found = true;
    const diff = Bun.spawn(
      [
        "diff",
        "-u",
        "--label",
        `${path} (repository)`,
        "--label",
        `${path} (preset)`,
        "--",
        now === undefined ? "/dev/null" : destination,
        "-",
      ],
      { stdin: new Blob([content]), stdout: "inherit", stderr: "inherit" },
    );
    await diff.exited;
  }
  return found;
}

/** The presets that keep checksums in a repository, one for each such file. */
function checkedPresets(presets: Preset[]): Map<string, Preset> {
  // Several presets carry the publisher; the one that is nothing else speaks for it.
  const owners = new Map<string, Preset>();
  for (const preset of presets)
    if (
      preset.checksums !== undefined &&
      (!owners.has(preset.checksums) ||
        preset.files.every((file) => file.createOnly !== true))
    )
      owners.set(preset.checksums, preset);
  return owners;
}

/** A repository that holds no copy names the shared tasks in its mise.toml by a commit of dotfiles. */
const BY_COMMIT =
  /(dotfiles\.git\/\/standard-presets\/(for-typescript|publishing\/tasks\.toml)\?ref=)([0-9a-f]{40})/u;

const own = (...words: string[]) =>
  ending(["jj", "--ignore-working-copy", ...words], {
    cwd: REPO_ROOT,
    timeoutMs: 20_000,
  });

/** Whether the shared files have changed since the commit that this mise.toml names; false when it names none. */
async function isBehind(settings: string): Promise<boolean> {
  const [, , part, ref = ""] = BY_COMMIT.exec(settings) ?? [];
  if (part === undefined) return false;
  const folders =
    part === "for-typescript"
      ? ["publishing", "typescript", "for-typescript"]
      : ["publishing"];
  const changed = await own(
    "diff",
    "--summary",
    "--from",
    ref,
    "--to",
    "alpha@origin",
    ...folders.map((folder) => `root:standard-presets/${folder}`),
  );
  // A commit that dotfiles does not have is no version of it.
  return changed.code !== 0 || changed.stdout !== "";
}

/** Names the published version of dotfiles in place of the one that the repository names now. */
async function raise(target: string): Promise<Result<number, RequestRefused>> {
  const file = join(target, "mise.toml");
  const settings = (await current(file)) ?? "";
  const alpha = await own(
    "log",
    "--no-graph",
    "-r",
    "alpha@origin",
    "-T",
    "commit_id",
  );
  if (!BY_COMMIT.test(settings) || alpha.code !== 0)
    return Result.err(
      new RequestRefused({
        message: BY_COMMIT.test(settings)
          ? alpha.stderr.trim()
          : `${file} names no commit of dotfiles`,
      }),
    );
  await Bun.write(file, settings.replace(BY_COMMIT, `$1${alpha.stdout}`));
  say(`${file} names ${alpha.stdout}; next there: mise lock, mise run check`);
  return Result.ok(0);
}

/** Reads the files of a repository as its alpha on the remote was last seen, or as they lie there when it has none. */
async function publishedFiles(
  repository: string,
): Promise<(path: string) => Promise<string | undefined>> {
  const shown = (...words: string[]) =>
    ending(["jj", "--ignore-working-copy", ...words], {
      cwd: repository,
      timeoutMs: 20_000,
    });
  const alpha = await shown(
    "log",
    "--no-graph",
    "-r",
    "alpha@origin",
    "-T",
    '"."',
  );
  if (alpha.code !== 0 || alpha.stdout !== ".")
    return (path) => current(join(repository, path));
  return async (path) => {
    const file = await shown(
      "file",
      "show",
      "-r",
      "alpha@origin",
      `root-file:${JSON.stringify(path)}`,
    );
    return file.code === 0 ? file.stdout : undefined;
  };
}

async function isStale(
  read: (path: string) => Promise<string | undefined>,
  checksums: string,
  preset: Preset,
): Promise<boolean> {
  if ((await read(checksums)) === undefined) return false;
  const owned = (await copies(preset)).filter((file) => !file.createOnly);
  const now = await Promise.all(owned.map(({ path }) => read(path)));
  return owned.some(({ content }, index) => now[index] !== content);
}

/** The tasks that the contract requires and this repository lacks, as mise-contract says it; undefined when it could not be asked. */
async function missingTasks(
  repository: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[] | undefined> {
  const asked = await ending([process.execPath, CONTRACT, repository], {
    cwd: repository,
    env,
    timeoutMs: 30_000,
  });
  // 0: nothing is missing; 1: the lines say what is; else mise could not list the tasks.
  if (asked.code !== 0 && asked.code !== 1) return undefined;
  return [...asked.stdout.matchAll(/^FAIL {2}(\S+) — unresolved/gmu)].map(
    ([, name = ""]) => name,
  );
}

async function tellMissing(repository: string): Promise<void> {
  // mise lists the tasks of a configuration with includes only when it is trusted, and nobody has run a task here yet. This
  // trusts it for the one question.
  const missing = await missingTasks(repository, {
    ...process.env,
    MISE_TRUSTED_CONFIG_PATHS: repository,
  });
  if (missing === undefined)
    say(
      "the tasks could not be listed (mise trust?): run mise-contract here when they can",
    );
  else if (missing.length > 0)
    say(`tasks still missing here: ${missing.join(" ")}`);
}

/** One line for each jj repository directly below `folder` that lacks required tasks. Only told: what it adds is its owner's to say. */
async function gaps(folder: string, names: readonly string[]): Promise<void> {
  const told = await Promise.all(
    names.map(async (name) => {
      const repository = join(folder, name);
      // A workspace of a repository has a file there, which names the repository.
      if (!(await exists(join(repository, ".jj/repo/store")))) return [];
      const missing = await missingTasks(repository);
      if (missing === undefined)
        return [`tasks unknown: ${name}; run mise-contract ${repository}`];
      if (missing.length === 0) return [];
      // Without the publisher the repository has not taken the shared way of working yet.
      return (await exists(join(repository, ".publishing/publish.ts"))) ||
        BY_COMMIT.test((await current(join(repository, "mise.toml"))) ?? "")
        ? [
            `missing tasks: ${name} ${missing.join(" ")}; mise run <name> fails there`,
          ]
        : [`not moved to the shared tasks yet: ${name}`];
    }),
  );
  for (const line of told.flat()) say(line);
}

/** One line for each repository directly below `folder` whose copy of a preset is not the present one; returns whether any is. */
async function stale(folder: string, presets: Preset[]): Promise<boolean> {
  const entries = await readdir(folder, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name);
  const told = await Promise.all(
    names.map(async (name) => {
      const repository = join(folder, name);
      const read = await publishedFiles(repository);
      const judged = await Promise.all(
        [...checkedPresets(presets)].map(async ([sums, preset]) =>
          (await isStale(read, sums, preset))
            ? [
                `stale copy: ${name} ${preset.name}; tell its owner: mise run preset -- diff ${preset.name} --to ${repository}`,
              ]
            : [],
        ),
      );
      const behind = await isBehind((await read("mise.toml")) ?? "");
      return [
        ...judged.flat(),
        ...(behind
          ? [
              `stale commit: ${name}; tell its owner: mise run preset -- raise --to ${repository}`,
            ]
          : []),
      ];
    }),
  );
  for (const line of told.flat()) say(line);
  await gaps(folder, names);
  return told.flat().length > 0;
}

/** The other presets whose copy the repository holds: what one copy leaves to another is there only when both are of one version. */
async function heldBeside(
  target: string,
  presets: Preset[],
  applied: Preset,
): Promise<Preset[]> {
  const held = await Promise.all(
    [...checkedPresets(presets)].map(async ([sums, preset]) =>
      sums !== applied.checksums &&
      (await current(join(target, sums))) !== undefined
        ? [preset]
        : [],
    ),
  );
  return held.flat();
}

async function run(
  action: string,
  name: string | undefined,
  to: string | undefined,
  onlyTell: boolean,
): Promise<Result<number, RequestRefused | DestinationIsLink | FileUnusable>> {
  const refused = (message: string) =>
    Result.err(new RequestRefused({ message }));
  const catalog = await discoverPresets(join(REPO_ROOT, "standard-presets"));
  if (!catalog.ok) return refused(catalog.error);
  if (action === "list") {
    for (const preset of catalog.presets)
      say(`${preset.name}\t${preset.description}`);
    return Result.ok(0);
  }
  if (action === "stale") {
    const folder = resolve(to ?? join(homedir(), "Workspace"));
    const readable = await Result.tryPromise({
      try: () => stale(folder, catalog.presets),
      catch: fileFailure(folder),
    });
    // A machine without that folder holds no copies.
    if (readable.isErr() && readable.error._tag === "FileUnusable")
      return Result.err(readable.error);
    return Result.ok(readable.isOk() && readable.value && !onlyTell ? 1 : 0);
  }
  if (action === "raise")
    return to === undefined
      ? refused("raise needs --to <directory>")
      : raise(resolve(to));
  if (action !== "apply" && action !== "diff")
    return refused(
      `unknown action ${action}: list, apply, diff, raise or stale`,
    );
  const preset = catalog.presets.find((entry) => entry.name === name);
  if (preset === undefined)
    return refused(`unknown preset ${name ?? "(none)"}: see list`);
  if (to === undefined) return refused(`${action} needs --to <directory>`);
  const target = resolve(to);
  const directory = await Result.tryPromise({
    try: () => stat(target),
    catch: fileFailure(target),
  });
  if (!directory.isOk() || !directory.value.isDirectory())
    return refused(
      `no directory at ${target}${directory.isErr() ? `: ${directory.error.message}` : ""}`,
    );
  const files = await copies(preset);
  if (action === "apply") {
    const unprotected = await formattedFolder(target, preset);
    if (unprotected !== undefined)
      say(
        `still to do: name ${unprotected}/ in .prettierignore or .oxfmtrc.json, if a formatter runs here; one that rewrites the copy breaks its checksum`,
      );
    // The checksums are what an earlier apply left.
    const again =
      preset.checksums !== undefined &&
      (await current(join(target, preset.checksums))) !== undefined;
    const applied = await apply(target, files, again);
    if (applied.isErr()) return Result.err(applied.error);
    const beside = await heldBeside(target, catalog.presets, preset);
    const others = await Promise.all(beside.map((held) => copies(held)));
    const also = await apply(target, others.flat(), true);
    if (also.isErr()) return Result.err(also.error);
    for (const line of await toDo(target, preset)) say(`still to do: ${line}`);
    // Whoever installs the publisher learns at once which of the tasks beside it are still to be written.
    if (preset.checksums?.startsWith(".publishing/") === true)
      await tellMissing(target);
    return Result.ok(0);
  }
  if (await differs(target, files)) return Result.ok(1);
  say(`${to} has the current ${preset.name} preset`);
  return Result.ok(0);
}

const parsed = cli({
  name: "preset",
  strictFlags: true,
  parameters: ["<action>", "[preset]"],
  help: {
    description:
      "list the presets; apply one to a repository, and bring the other copies it holds to the same version (its own files are kept); diff a repository's copy, exit 1 when it differs; raise lets a repository without copies name the published version; stale names the repositories below ~/Workspace (or --to) with an old copy on alpha, exit 1 when there is one, or without a task that the contract requires.",
  },
  flags: {
    to: { type: String, description: "The repository" },
    onlyTell: {
      type: Boolean,
      default: false,
      description: "stale: exit 0 although a copy is old",
    },
  },
});
const outcome = await run(
  parsed._.action,
  parsed._.preset,
  parsed.flags.to,
  parsed.flags.onlyTell,
);
if (outcome.isOk()) process.exitCode = outcome.value;
else {
  process.stderr.write(`preset: ${outcome.error.message}\n`);
  process.exitCode = 2;
}
