// `mise run preset`: start a repository from the files of a language, or name the repositories that do not follow the published dotfiles.
// Consumer: a person or an agent setting up a repository; `stale` runs after every pull here (the task preset:stale).
// Exit: 0 done; 1 for `stale`, a repository is behind; 2 usage.
import {
  exists,
  fileFailure,
  type FileUnusable,
  isLink,
} from "@dotfiles/shared/src/files.ts";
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

type Starter = { path: string; content: string };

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

const Shared = z.object({
  tools: z.record(z.string(), z.unknown()),
  settings: z.record(z.string(), z.unknown()),
});

/** A value of tools.toml as bun fmt writes it, or a new repository would refuse its own mise.toml. */
const written = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map((item) => written(item)).join(", ")}]`
    : JSON.stringify(value);

/** A template's mise.toml with "*" replaced by the shared values and by the published commit of dotfiles. */
async function shared(content: string, commit: string): Promise<string> {
  const given = Shared.safeParse(
    Bun.TOML.parse(
      await Bun.file(
        join(REPO_ROOT, "standard-presets/publishing/tools.toml"),
      ).text(),
    ),
  );
  const values = given.success
    ? { ...given.data.tools, ...given.data.settings }
    : {};
  return content
    .replace("?ref=*", `?ref=${commit}`)
    .replaceAll(/^(\w+) = "\*"$/gmu, (whole, name: string) =>
      values[name] === undefined ? whole : `${name} = ${written(values[name])}`,
    );
}

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

async function starters(preset: Preset, commit: string): Promise<Starter[]> {
  return Promise.all(
    preset.files.map(async ({ source, destination }) => {
      const text = await Bun.file(join(preset.directory, source)).text();
      if (source === "package.json")
        return { path: destination, content: await pinned(text) };
      return {
        path: destination,
        content:
          destination === "mise.toml" ? await shared(text, commit) : text,
      };
    }),
  );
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

/** Writes the files that are not there yet; one that is there belongs to the repository. */
async function apply(
  target: string,
  files: Starter[],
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
  for (const { path, content } of files) {
    const destination = join(target, path);
    if ((await current(destination)) !== undefined) {
      say(`kept ${path}: this repository's own`);
      continue;
    }
    await mkdir(dirname(destination), { recursive: true });
    await Bun.write(destination, content);
    say(`wrote ${path}`);
  }
  return Result.ok(undefined);
}

/** How a repository names the shared tasks in its mise.toml. */
const BY_COMMIT =
  /dotfiles\.git\/\/standard-presets\/(for-typescript|publishing\/tasks\.toml)\?ref=([0-9a-f]{40})/u;

const own = (...words: string[]) =>
  ending(["jj", "--ignore-working-copy", ...words], {
    cwd: REPO_ROOT,
    timeoutMs: 20_000,
  });

/** Whether the shared files have changed since the commit that this mise.toml names; false when it names none. */
async function isBehind(settings: string): Promise<boolean> {
  const [, part, ref = ""] = BY_COMMIT.exec(settings) ?? [];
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

/** The published commit of dotfiles. */
async function published(): Promise<Result<string, RequestRefused>> {
  const alpha = await own(
    "log",
    "--no-graph",
    "-r",
    "alpha@origin",
    "-T",
    "commit_id",
  );
  return alpha.code === 0
    ? Result.ok(alpha.stdout)
    : Result.err(new RequestRefused({ message: alpha.stderr.trim() }));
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

/** The tasks that the contract requires and this repository lacks, as mise-contract says it; undefined when it could not be asked. */
async function missingTasks(repository: string): Promise<string[] | undefined> {
  const asked = await ending([process.execPath, CONTRACT, repository], {
    cwd: repository,
    timeoutMs: 30_000,
  });
  // 0: nothing is missing; 1: the lines say what is; else mise could not list the tasks.
  if (asked.code !== 0 && asked.code !== 1) return undefined;
  return [...asked.stdout.matchAll(/^FAIL {2}(\S+) — unresolved/gmu)].map(
    ([, name = ""]) => name,
  );
}

/** Until 2026-12-30 each repository held copies of the shared files. They work without dotfiles, and get no change any more. */
const OLD_COPY = ".publishing/publish.ts";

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
      // One that neither names the shared tasks nor holds the older copy of them has not taken the shared way of working yet.
      return (await exists(join(repository, OLD_COPY))) ||
        BY_COMMIT.test((await current(join(repository, "mise.toml"))) ?? "")
        ? [
            `missing tasks: ${name} ${missing.join(" ")}; mise run <name> fails there`,
          ]
        : [`not moved to the shared tasks yet: ${name}`];
    }),
  );
  for (const line of told.flat()) say(line);
}

/** One line for each repository directly below `folder` that is not on the published shared files; returns whether any is not. */
async function stale(folder: string): Promise<boolean> {
  const entries = await readdir(folder, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name);
  const told = await Promise.all(
    names.map(async (name) => {
      const read = await publishedFiles(join(folder, name));
      if ((await read(OLD_COPY)) !== undefined)
        return [
          `holds copies: ${name}; they get no change any more. To follow dotfiles: "From copies to a commit" in standard-presets/README.md`,
        ];
      return (await isBehind((await read("mise.toml")) ?? ""))
        ? [`behind: ${name}; mise run up there takes the published dotfiles`]
        : [];
    }),
  );
  for (const line of told.flat()) say(line);
  await gaps(folder, names);
  return told.flat().length > 0;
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
      try: () => stale(folder),
      catch: fileFailure(folder),
    });
    // A machine without that folder has no repositories to name.
    if (readable.isErr() && readable.error._tag === "FileUnusable")
      return Result.err(readable.error);
    return Result.ok(readable.isOk() && readable.value && !onlyTell ? 1 : 0);
  }
  if (action !== "apply")
    return refused(`unknown action ${action}: list, apply or stale`);
  const preset = catalog.presets.find((entry) => entry.name === name);
  if (preset === undefined)
    return refused(`unknown preset ${name ?? "(none)"}: see list`);
  if (to === undefined) return refused("apply needs --to <directory>");
  const target = resolve(to);
  const directory = await Result.tryPromise({
    try: () => stat(target),
    catch: fileFailure(target),
  });
  if (!directory.isOk() || !directory.value.isDirectory())
    return refused(
      `no directory at ${target}${directory.isErr() ? `: ${directory.error.message}` : ""}`,
    );
  const commit = await published();
  if (commit.isErr()) return Result.err(commit.error);
  const applied = await apply(target, await starters(preset, commit.value));
  if (applied.isErr()) return Result.err(applied.error);
  say(
    "next there: jj git init --colocate, mise trust, mise lock, mise run setup",
  );
  return Result.ok(0);
}

const parsed = cli({
  name: "preset",
  strictFlags: true,
  parameters: ["<action>", "[preset]"],
  help: {
    description:
      "list the presets; apply one to a new repository (a file that is there is kept); stale names the repositories below ~/Workspace (or --to) that hold copies or name an older dotfiles on alpha, exit 1 when there is one, and those without a task that the contract requires.",
  },
  flags: {
    to: { type: String, description: "The repository" },
    onlyTell: {
      type: Boolean,
      default: false,
      description: "stale: exit 0 although a repository is behind",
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
