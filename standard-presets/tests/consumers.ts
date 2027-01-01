// Repositories that name the shared files by a commit, as every one does. What mise fetches is the checkout of these tests, from this
// machine: git reads the address of dotfiles as the address of a store in the scratch folder. Everything after that is real.
import { expect } from "bun:test";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ending } from "@dotfiles/shared/src/program.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

const DOTFILES = "https://github.com/fuyutarow/dotfiles.git";
export type SharedPart = "for-typescript" | "publishing/tasks.toml";
export const named = (part: SharedPart, ref: string): string =>
  `git::${DOTFILES}//standard-presets/${part}?ref=${ref}`;

/** The entries of Bun and jj in the lock of dotfiles, so that no test asks for them again. */
async function sharedLock(): Promise<string> {
  const text = await Bun.file(join(REPO_ROOT, "mise.lock")).text();
  const [head = "", ...tools] = text.split(/^(?=\[\[tools\.)/mu);
  return [
    head,
    ...tools.filter((entry) => /^\[\[tools\.(?:bun|jj)\]\]/u.test(entry)),
  ].join("");
}

export async function consumers(name: string) {
  const scratch = await mkdtemp(join(tmpdir(), `${name}-`));
  const store = join(scratch, "store");
  const env: Record<string, string | undefined> = {
    ...process.env,
    JJ_USER: "Fixture",
    JJ_EMAIL: "fixture@example.test",
    // The owner, whoever runs the tests: a session is refused in a shared checkout.
    CLAUDE_CODE_SESSION_ID: "",
    CODEX_SESSION_ID: "",
    // Fixes the output format of `bun lint` to the agent one, whoever runs the tests (it differs without AGENT or CLAUDECODE).
    AGENT: "1",
    XDG_STATE_HOME: join(scratch, "state"),
    // Nothing of whoever runs the tests is read, except the tools that are installed already.
    MISE_CONFIG_DIR: join(scratch, "settings"),
    MISE_DATA_DIR:
      process.env["MISE_DATA_DIR"] ?? join(homedir(), ".local/share/mise"),
    MISE_CACHE_DIR: join(scratch, "cache"),
    MISE_CEILING_PATHS: scratch,
    MISE_TRUSTED_CONFIG_PATHS: scratch,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${store}/.git.insteadOf`,
    GIT_CONFIG_VALUE_0: DOTFILES,
  };
  const runWith = async (
    more: Record<string, string>,
    cwd: string,
    ...argv: string[]
  ) => {
    const { code, stdout, stderr } = await ending(argv, {
      cwd,
      env: { ...env, ...more },
      timeoutMs: 110_000,
    });
    return { code, stdout, text: stdout + stderr };
  };
  const run = (cwd: string, ...argv: string[]) => runWith({}, cwd, ...argv);
  /** Runs what has to succeed. */
  const must = async (cwd: string, ...argv: string[]): Promise<string> => {
    const { code, stdout, text } = await run(cwd, ...argv);
    expect(code, text).toBe(0);
    return stdout;
  };

  /** Publishes what the store holds as its alpha; returns the commit. */
  const publish = async (): Promise<string> => {
    await must(store, "jj", "commit", "-m", "shared");
    await must(store, "jj", "bookmark", "set", "alpha", "-r", "@-");
    const id = ["--no-graph", "-r", "@-", "-T", "commit_id"];
    return must(store, "jj", "log", ...id);
  };
  for (const part of ["publishing", "typescript", "for-typescript"])
    await cp(
      join(REPO_ROOT, "standard-presets", part),
      join(store, "standard-presets", part),
      { recursive: true, verbatimSymlinks: true },
    );
  await must(store, "jj", "git", "init", "--colocate");
  await must(store, "jj", "bookmark", "create", "alpha", "-r", "@");
  const ref = await publish();
  const lock = await sharedLock();

  /** What `preset -- apply` writes into an empty folder, with the commit of the store in place of the published one. */
  const applied = async (preset: string): Promise<string> => {
    const repo = await mkdtemp(join(scratch, `${preset}-`));
    const cli = join(REPO_ROOT, "standard-presets/src/cli.ts");
    await must(repo, process.execPath, cli, "apply", preset, "--to", repo);
    const config = Bun.file(join(repo, "mise.toml"));
    await Bun.write(
      config,
      (await config.text()).replace(/\?ref=[0-9a-f]{40}/u, `?ref=${ref}`),
    );
    await Bun.write(join(repo, "mise.lock"), lock);
    return repo;
  };

  /** A new TypeScript repository with one program that a task starts; its packages are those of dotfiles, so none is fetched. */
  const typescript = async (): Promise<string> => {
    const repo = await applied("typescript");
    await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"));
    await rm(join(repo, "src/zod.ts"));
    const files: Record<string, string> = {
      "package.json": `${JSON.stringify({ type: "module", private: true, imports: { "#src/*": "./src/*" } }, undefined, 2)}\n`,
      "tools/hello.ts":
        'import { greeting } from "#src/greeting.ts";\n\nprocess.stdout.write(`${greeting}\\n`);\n',
      "src/greeting.ts": 'export const greeting = "hello";\n',
      "README.md":
        '# Repository\n\n```bash\ncommand -v mise || { curl -fsSL https://mise.run | sh; export PATH="$HOME/.local/bin:$PATH"; }\nmise bootstrap --from https://github.com/example/repository.git --from-dir ~/Workspace/repository --only task\n```\n',
    };
    for (const [path, content] of Object.entries(files))
      await Bun.write(join(repo, path), content);
    await append(
      join(repo, "mise.toml"),
      '\n[tasks]\nhello = "bun tools/hello.ts"\nsetup = "true"\n',
    );
    return repo;
  };

  /** The mise.toml of a repository without a language: its tasks, one a line, stand before what else is given. */
  const shared = await Bun.file(
    join(REPO_ROOT, "standard-presets/publishing/tools.toml"),
  ).text();
  const settings = (tasks: string, more = ""): string =>
    `${shared}
[task_config]
includes = ["${named("publishing/tasks.toml", ref)}"]

[tasks]
# replaces lint:start -- this fixture has no README
"lint:start" = "true"
${tasks}
${more}`;

  /** A folder with exactly these files and the lock. */
  const folder = async (files: Record<string, string>): Promise<string> => {
    const repo = await mkdtemp(join(scratch, "repo-"));
    for (const [path, content] of Object.entries({
      "mise.lock": lock,
      ...files,
    }))
      await Bun.write(join(repo, path), content);
    return repo;
  };

  /** What push and check ask before any task runs, one line each. */
  const refusals = async (repo: string): Promise<string[]> => {
    const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
    const asked = `const { refusalsBeforeTasks } = await import(${JSON.stringify(program)}); process.stdout.write((await refusalsBeforeTasks(process.cwd())).join("\\n"));`;
    const said = await must(repo, process.execPath, "-e", asked);
    return said.split("\n").filter((line) => line !== "");
  };

  return {
    scratch,
    store,
    ref,
    lock,
    env,
    run,
    runWith,
    must,
    publish,
    applied,
    typescript,
    settings,
    folder,
    refusals,
    remove: () => rm(scratch, { recursive: true, force: true }),
  };
}

export async function append(path: string, more: string): Promise<void> {
  await Bun.write(path, `${await Bun.file(path).text()}${more}`);
}

/** Replaces text that has to be there. */
export async function edit(
  path: string,
  from: string,
  to: string,
): Promise<void> {
  const text = await Bun.file(path).text();
  expect(text).toContain(from);
  await Bun.write(
    path,
    text.replace(from, () => to),
  );
}
