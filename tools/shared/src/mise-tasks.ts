// A repository's mise tasks as its TOML declares them: [tasks] of mise.toml plus every file under
// [task_config] includes, where each top-level table is a task. A reader of mise.toml alone goes
// silent once a task moves to an included file: the gated-commit hook let a bare `jj commit` through
// in coralbase that way (found 2026-12-23).
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "#src/repo-root.ts";
import { errorMessage, Result, TaggedError } from "#src/result.ts";
import { z } from "#src/zod.ts";

/** A task file cannot be read, parsed or shaped as declared, so the task list is refused. */
export class MiseTasksUnreadable extends TaggedError("MiseTasksUnreadable")<{
  message: string;
}> {}

/** A table, or the command or list of commands alone: `"lint:data" = "bun tools/check-data.ts"`. */
const Task = z.union([
  z.looseObject({ run: z.unknown().optional() }),
  z
    .union([z.string(), z.array(z.unknown())])
    .transform((run): { [key: string]: unknown; run?: unknown } => ({ run })),
]);
export type MiseTasks = Record<string, z.infer<typeof Task>>;
const Tasks = z.record(z.string(), Task);
const Config = z.looseObject({
  tasks: Tasks.default({}),
  task_config: z
    .looseObject({ includes: z.array(z.string()).default([]) })
    .default({ includes: [] }),
});

async function readToml<T>(
  path: string,
  schema: z.ZodType<T>,
): Promise<Result<T, MiseTasksUnreadable>> {
  const read = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      Bun.TOML.parse(await Bun.file(path).text()),
    catch: (error: unknown) =>
      new MiseTasksUnreadable({
        message: `${path}: ${errorMessage(error)}`,
      }),
  });
  if (read.isErr()) return Result.err(read.error);
  const parsed = schema.safeParse(read.value);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(
        new MiseTasksUnreadable({
          message: `${path}: ${z.prettifyError(parsed.error)}`,
        }),
      );
}

/** The shared tasks that a repository names by a commit of dotfiles. Read from this checkout: their names are what is asked here. */
const SHARED =
  /^git::https:\/\/github\.com\/fuyutarow\/dotfiles\.git\/\/(standard-presets\/[\w./-]+)\?ref=[0-9a-f]{40}$/u;

const placeOf = (root: string, include: string): string => {
  const shared = SHARED.exec(include)?.[1];
  return shared === undefined
    ? resolve(root, include)
    : join(REPO_ROOT, shared);
};

async function tomlFilesUnder(path: string): Promise<string[]> {
  if ((await stat(path)).isFile()) return [path];
  const entries = await readdir(path, { recursive: true });
  return entries
    .filter((entry) => entry.endsWith(".toml"))
    .toSorted()
    .map((entry) => join(path, entry));
}

/** The TOML files that declare tasks, mise.toml first; an error names the file that cannot be read. */
export async function miseTaskFiles(
  root: string,
): Promise<Result<string[], MiseTasksUnreadable>> {
  const main = join(root, "mise.toml");
  const config = await readToml(main, Config);
  if (config.isErr()) return Result.err(config.error);
  const { includes } = config.value.task_config;
  return Result.tryPromise({
    try: async () => {
      const included = await Promise.all(
        includes.map((include) => tomlFilesUnder(placeOf(root, include))),
      );
      return [main, ...included.flat()];
    },
    catch: (error: unknown) =>
      new MiseTasksUnreadable({
        message: `${main} [task_config] includes: ${errorMessage(error)}`,
      }),
  });
}

/** Every declared task by name; an error when any file is unreadable, not TOML, or has another shape. */
export async function miseTasks(
  root: string,
): Promise<Result<MiseTasks, MiseTasksUnreadable>> {
  const files = await miseTaskFiles(root);
  if (files.isErr()) return Result.err(files.error);
  const tasks: MiseTasks = {};
  for (const [index, file] of files.value.entries()) {
    const declared =
      index === 0
        ? (await readToml(file, Config)).map((config) => config.tasks)
        : await readToml(file, Tasks);
    if (declared.isErr()) return Result.err(declared.error);
    Object.assign(tasks, declared.value);
  }
  return Result.ok(tasks);
}
