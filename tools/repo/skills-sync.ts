// Copy in-house skills to Claude Code and Codex, and retire the local plugin and the copies of skills that are gone. The skills of other
// makers are links that mise makes from config/mise/dotfiles.toml; here only the real folders in their way are put aside.

import { entry as runToExit } from "@dotfiles/shared/src/entry.ts";
import { exists, fileFailure } from "@dotfiles/shared/src/files.ts";
import { run, ending } from "@dotfiles/shared/src/program.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  writeFile,
  rename,
  rm,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve, dirname } from "node:path";
import { cli } from "cleye";
import { consola } from "consola";
import { leave } from "@dotfiles/shared/src/leave.ts";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import {
  homePathRefusals,
  inHouseLayoutRefusals,
  readThirdPartyNames,
  skillFiles,
} from "#root/skills-declaration.ts";
import {
  prepareSkillCopy,
  sourceDigester,
  skillEntries,
  unresolvedSkillImports,
} from "#root/skills-copy.ts";

const USAGE =
  "Usage: bun tools/repo/skills-sync.ts [--dry-run] [--dotfiles <path>] [--home <path>]\n";

/** The Claude plugin uninstall failed, or answered in a form this sync cannot read. */
class PluginUninstallRefused extends TaggedError("PluginUninstallRefused")<{
  message: string;
}> {}

/** The in-house state file cannot be read, or does not match its schema. */
class InHouseStateRefused extends TaggedError("InHouseStateRefused")<{
  message: string;
}> {}

function print(line: string): void {
  consola.info(line);
}

function fail(line: string): void {
  consola.error(line);
}

const InHouseStateSchema = z.strictObject({
  version: z.literal(1),
  skills: z.record(z.string(), z.string()),
  sources: z
    .record(
      z.string(),
      z.object({
        digest: z.string(),
        inputs: z.array(z.string()),
      }),
    )
    .optional(),
});

type PreparedSkills = string | { root: string; reused: Map<string, string> };

// Both names are on the same filesystem. Exchange is the only mutation of an
// existing live skill; a killed copy or cleanup cannot expose a partial tree.
function exchangeSkills(left: string, right: string): string | undefined {
  const a = Buffer.from(`${left}\0`);
  const b = Buffer.from(`${right}\0`);
  if (process.platform === "linux") {
    const libc = dlopen("libc.so.6", {
      renameat2: {
        args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
    });
    using _libc = {
      [Symbol.dispose]: () => {
        libc.close();
      },
    };
    return libc.symbols.renameat2(-100, ptr(a), -100, ptr(b), 2) === 0
      ? undefined
      : `atomic skill exchange failed: ${left}`;
  }
  if (process.platform === "darwin") {
    const libc = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
    });
    using _libc = {
      [Symbol.dispose]: () => {
        libc.close();
      },
    };
    return libc.symbols.renamex_np(ptr(a), ptr(b), 2) === 0
      ? undefined
      : `atomic skill exchange failed: ${left}`;
  }
  return `atomic skill exchange unsupported on ${process.platform}`;
}

async function installPreparedSkills(
  root: string,
  names: readonly string[],
  prepared: PreparedSkills,
): Promise<string | undefined> {
  await mkdir(root, { recursive: true });
  const transaction = await mkdtemp(join(root, ".dotfiles-skills-sync-"));
  await using _transaction = {
    [Symbol.asyncDispose]: () =>
      rm(transaction, { recursive: true, force: true }),
  };
  for (const name of names) {
    const staged = join(transaction, name);
    const target = join(root, name);
    await cp(preparedSkill(prepared, name), staged, {
      recursive: true,
      dereference: true,
    });
    if (!(await pathPresent(target))) {
      await rename(staged, target);
      continue;
    }
    const error = exchangeSkills(staged, target);
    if (error !== undefined) return error;
  }
  return undefined;
}

async function cleanSkillStages(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
  for (const entry of await readdir(root)) {
    if (entry.startsWith(".dotfiles-skills-sync-"))
      await rm(join(root, entry), { recursive: true, force: true });
  }
}
function preparedSkill(prepared: PreparedSkills, name: string): string {
  if (typeof prepared === "string") return resolve(prepared, name);
  return prepared.reused.get(name) ?? resolve(prepared.root, name);
}

type InHouseState = z.infer<typeof InHouseStateSchema>;

const InstalledPluginsSchema = z.looseObject({
  plugins: z.record(z.string(), z.array(z.looseObject({ scope: z.string() }))),
});

type CommandResult = { code: number; out: string; err: string };

async function runClaude(
  args: string[],
  home: string,
  cwd: string,
): Promise<CommandResult> {
  const result = await run(["claude", ...args], {
    timeoutMs: 30_000,
    cwd,
    env: { ...process.env, HOME: home },
  });
  if (result.isOk())
    return { code: 0, out: result.value.stdout, err: result.value.stderr };
  const failure = result.error;
  return failure._tag === "ProgramFailed"
    ? { code: failure.exitCode ?? 1, out: failure.stdout, err: failure.stderr }
    : { code: 127, out: "", err: failure.message };
}

function jsonLastLine<T>(
  result: CommandResult,
  schema: z.ZodType<T>,
  label: string,
) {
  if (result.code !== 0) {
    const detail = result.err.trim();
    return Result.err(
      new PluginUninstallRefused({
        message: `${label} exited ${result.code}: ${detail.length > 0 ? detail : result.out.trim()}`,
      }),
    );
  }
  const line = result.out.trim().split(/\r?\n/u).at(-1) ?? "";
  const checked = jsonOf(schema).safeParse(line);
  if (!checked.success)
    return Result.err(
      new PluginUninstallRefused({
        message: `${label} returned invalid JSON: ${checked.error.message}`,
      }),
    );
  return Result.ok(checked.data);
}

async function loadInHouseState(home: string) {
  const path = resolve(home, ".agents/.dotfiles-skills.json");
  const raw = await readFile(path, "utf8").then(
    (value) => Result.ok(value),
    (error: unknown) => Result.err(error),
  );
  if (raw.isErr()) {
    const code = z.object({ code: z.literal("ENOENT") }).safeParse(raw.error);
    if (!code.success)
      return Result.err(
        new InHouseStateRefused({
          message: `cannot read ${path}: ${errorMessage(raw.error)}`,
        }),
      );
    const empty: InHouseState = { version: 1, skills: {} };
    return Result.ok(empty);
  }
  const checked = jsonOf(InHouseStateSchema).safeParse(raw.value);
  return checked.success
    ? Result.ok(checked.data)
    : Result.err(
        new InHouseStateRefused({
          message: `invalid ${path}: ${checked.error.message}`,
        }),
      );
}

async function writeInHouseState(
  home: string,
  state: InHouseState,
): Promise<string | undefined> {
  const directory = resolve(home, ".agents");
  const path = resolve(directory, ".dotfiles-skills.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  const written = await Result.tryPromise({
    try: async () => {
      await mkdir(directory, { recursive: true });
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
        flag: "wx",
      });
      await rename(temporary, path);
    },
    catch: fileFailure(path),
  });
  if (written.isOk()) return undefined;
  await rm(temporary, { force: true });
  return errorMessage(written.error);
}

async function uninstallDotfilesPlugin(
  home: string,
  root: string,
  dryRun: boolean,
): Promise<string | undefined> {
  if (dryRun) {
    print(
      "[dry-run] would uninstall dotfiles@dotfiles from every installed scope",
    );
    return undefined;
  }
  const installedPath = resolve(home, ".claude/plugins/installed_plugins.json");
  const present = await exists(installedPath);
  if (!present) return undefined;
  const installed = jsonOf(InstalledPluginsSchema).safeParse(
    await readFile(installedPath, "utf8"),
  );
  if (!installed.success)
    return `cannot inspect ${installedPath}: ${installed.error.message}`;
  const scopes = [
    ...new Set(
      (installed.data.plugins["dotfiles@dotfiles"] ?? []).map(
        (plugin) => plugin.scope,
      ),
    ),
  ];
  for (const scope of scopes) {
    const removed = jsonLastLine(
      await runClaude(
        [
          "plugin",
          "uninstall",
          "dotfiles@dotfiles",
          "--scope",
          scope,
          "--json",
        ],
        home,
        root,
      ),
      z.object({ outcome: z.string(), message: z.string() }),
      "claude plugin uninstall",
    );
    if (removed.isErr()) return removed.error.message;
    if (removed.value.outcome !== "ok")
      return `claude plugin uninstall failed: ${removed.value.message}`;
  }
  return undefined;
}

/** The folders below the home folder where Codex and Claude Code read skills. */
const SKILL_HOMES = [".agents/skills", ".claude/skills"] as const;

async function syncInHouse(
  home: string,
  base: (typeof SKILL_HOMES)[number],
  root: string,
  names: readonly string[],
  dryRun: boolean,
  prepared: PreparedSkills = resolve(root, "agents/skills"),
): Promise<string | undefined> {
  const source = resolve(root, "agents/skills");
  const skillsRoot = resolve(home, base);
  const install: string[] = [];
  for (const name of names) {
    const wanted = await treeDigest(preparedSkill(prepared, name));
    if (
      wanted === undefined ||
      (await treeDigest(resolve(skillsRoot, name))) !== wanted
    )
      install.push(name);
  }
  if (dryRun) {
    for (const name of names.toSorted())
      print(
        install.includes(name)
          ? `[dry-run] would copy ${base}/${name} from ${join(source, name)}`
          : `[dry-run] would keep the current ${base}/${name}`,
      );
    return undefined;
  }
  if (install.length === 0) return undefined;
  const installError = await installPreparedSkills(
    skillsRoot,
    install,
    prepared,
  );
  if (installError !== undefined) return installError;
  const mismatched: string[] = [];
  for (const name of install)
    if (
      (await treeDigest(resolve(skillsRoot, name))) !==
      (await treeDigest(preparedSkill(prepared, name)))
    )
      mismatched.push(name);
  return mismatched.length > 0
    ? `${base} copies do not match the repository: ${mismatched.join(", ")}`
    : undefined;
}

async function recordInHouseState(
  home: string,
  root: string,
  names: readonly string[],
  prepared: PreparedSkills = resolve(root, "agents/skills"),
  sources?: InHouseState["sources"],
): Promise<string | undefined> {
  const skills: Record<string, string> = {};
  for (const name of names)
    skills[name] = (await treeDigest(preparedSkill(prepared, name))) ?? "";
  const writeError = await writeInHouseState(home, {
    version: 1,
    skills,
    sources,
  });
  return writeError === undefined
    ? undefined
    : `could not record in-house skill state: ${writeError}`;
}

// Other lookups run beside this one (Promise.all), so a failed inspection ends the program with
// `leave`: it delivers what was written, then exits with the same status 1.
async function pathPresent(path: string): Promise<boolean> {
  return Promise.try(() => lstat(path)).then(
    () => true,
    async (error: unknown): Promise<boolean> => {
      const parsed = z.object({ code: z.string() }).safeParse(error);
      if (parsed.success && parsed.data.code === "ENOENT") return false;
      fail(`FATAL: cannot inspect ${path}: ${errorMessage(error)}`);
      return leave(1);
    },
  );
}

async function previousInHouseNames(
  home: string,
  dotfiles: string,
): Promise<Set<string>> {
  const state = (await loadInHouseState(home)).unwrapOr({
    version: 1,
    skills: {},
  });
  const archive = resolve(dotfiles, "archives/skills/README.md");
  const text = (await pathPresent(archive))
    ? await readFile(archive, "utf8")
    : "";
  // Only table entries identify retired skills; prose may mention active successors.
  const archived = [
    ...text.matchAll(
      /^\|\s*(?:\[`([a-z0-9][a-z0-9-]{0,63})`\]\([^)]*\)|`([a-z0-9][a-z0-9-]{0,63})`)\s*\|/gmu,
    ),
  ].map((match) => match[1] ?? match[2] ?? "");
  const present = await Promise.all(
    archived.map(async (name) => ({
      name,
      paths: await Promise.all(
        [".agents/skills", ".claude/skills"].map((base) =>
          pathPresent(resolve(home, base, name)),
        ),
      ),
    })),
  );
  return new Set([
    ...Object.keys(state.skills),
    ...present
      .filter((entry) => entry.paths.some(Boolean))
      .map((entry) => entry.name),
  ]);
}

async function retireCopies(
  home: string,
  base: string,
  names: readonly string[],
): Promise<string | undefined> {
  for (const name of names) {
    const target = resolve(home, base, name);
    if (!(await pathPresent(target))) continue;
    const { code, stderr } = await ending(["rip", target], {
      timeoutMs: 30_000,
    });
    if (code !== 0 || (await pathPresent(target)))
      return `could not retire ${target}: ${stderr.trim()}`;
    print(`put aside ${base}/${name}`);
  }
  return undefined;
}

/** mise leaves a real folder that stands where its link belongs, such as the copy of an earlier installer. */
async function foldersInTheWay(
  home: string,
  base: string,
  names: readonly string[],
): Promise<string[]> {
  const found = await Promise.all(
    names.map(async (name) => {
      const path = resolve(home, base, name);
      return (await pathPresent(path)) && !(await lstat(path)).isSymbolicLink()
        ? [name]
        : [];
    }),
  );
  return found.flat();
}

/** Undefined when there is no tree that can be read whole; every caller then rewrites or refuses. */
async function treeDigest(root: string): Promise<string | undefined> {
  const top = await Result.tryPromise({
    try: () => lstat(root),
    catch: fileFailure(root),
  });
  if (top.isErr() || !top.value.isDirectory()) return undefined;
  const result = await Result.tryPromise({
    try: async () => {
      const hash = createHash("sha256");
      const visit = async (
        directory: string,
        prefix: string,
      ): Promise<void> => {
        const entries = (
          await readdir(directory, { withFileTypes: true })
        ).toSorted((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
          const fullPath = join(directory, entry.name);
          const relPath =
            prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          const info = await lstat(fullPath);
          if (info.isSymbolicLink()) {
            hash.update(`link\0${relPath}\0${await readlink(fullPath)}\0`);
          } else if (info.isDirectory()) {
            hash.update(`dir\0${relPath}\0`);
            await visit(fullPath, relPath);
          } else {
            hash.update(`file\0${relPath}\0`);
            hash.update(await readFile(fullPath));
            hash.update("\0");
          }
        }
      };
      await visit(root, "");
      return hash.digest("hex");
    },
    catch: fileFailure(root),
  });
  return result.unwrapOr(undefined);
}

async function main(): Promise<void> {
  const parsed = cli({
    name: "skills-sync.ts",
    strictFlags: true,

    parameters: [],
    help: {
      description:
        "Copy in-house skills to Claude Code and Codex, and retire the dotfiles plugin and what stands in the way of the links of mise.",
    },
    flags: {
      dryRun: { type: Boolean, default: false },
      dotfiles: { type: String },
      home: { type: String },
    },
  });

  if (parsed._.length > 0) {
    fail(`unexpected positional argument: ${parsed._[0]}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const home = parsed.flags.home ?? process.env["HOME"] ?? homedir();
  const dotfiles =
    parsed.flags.dotfiles ?? process.env["DOTFILES"] ?? REPO_ROOT;
  const thirdParty = await readThirdPartyNames(dotfiles);
  if (thirdParty.isErr()) {
    fail(`FATAL: ${thirdParty.error.message}`);
    process.exitCode = 1;
    return;
  }

  const layoutRefusals = await inHouseLayoutRefusals(
    resolve(dotfiles, "agents/skills"),
  );
  if (layoutRefusals.length > 0) {
    for (const refusal of layoutRefusals) fail(`FATAL: ${refusal.message}`);
    process.exitCode = 1;
    return;
  }

  const names = thirdParty.value;
  const inHouseFiles = await skillFiles(resolve(dotfiles, "agents/skills"));
  if (inHouseFiles.isErr()) {
    fail(`FATAL: ${inHouseFiles.error.message}`);
    process.exitCode = 1;
    return;
  }
  const inHouseNames = inHouseFiles.value.map((skill) =>
    basename(dirname(resolve(skill.path))),
  );
  const inHouseSet = new Set(inHouseNames);
  const overlap = names.filter((name) => inHouseSet.has(name));
  if (overlap.length > 0) {
    fail(
      `FATAL: third-party names overlap in-house skills: ${overlap.join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }

  const refusals = parsed.flags.dryRun
    ? []
    : await homePathRefusals(home, dotfiles, inHouseNames, inHouseNames);
  for (const refusal of refusals) fail(refusal);
  if (refusals.length > 0) {
    process.exitCode = 3;
    return;
  }

  if (parsed.flags.dryRun) {
    const plan = async (): Promise<void> => {
      const pluginError = await uninstallDotfilesPlugin(home, dotfiles, true);
      if (pluginError !== undefined) {
        fail(`FATAL: ${pluginError}`);
        process.exitCode = 1;
        return;
      }
      for (const base of SKILL_HOMES) {
        const error = await syncInHouse(
          home,
          base,
          dotfiles,
          inHouseNames,
          true,
        );
        if (error !== undefined) {
          fail(`FATAL: ${error}`);
          process.exitCode = 1;
          return;
        }
      }
    };
    return plan();
  }

  const syncUnderLock = async (): Promise<void> => {
    await mkdir(resolve(home, ".agents"), { recursive: true });
    const lockFile = await open(
      resolve(home, ".agents/.dotfiles-skills-sync.lock"),
      "a",
    );
    const libc = dlopen(
      process.platform === "darwin"
        ? "/usr/lib/libSystem.B.dylib"
        : "libc.so.6",
      {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      },
    );
    await using _lock = {
      [Symbol.asyncDispose]: async () => {
        await lockFile.close();
        libc.close();
      },
    };
    if (libc.symbols.flock(lockFile.fd, 2 | 4) !== 0) {
      fail("FATAL: another skills sync holds the installation lock");
      process.exitCode = 1;
      return;
    }
    for (const base of SKILL_HOMES) await cleanSkillStages(resolve(home, base));
    const preparedRoot = await mkdtemp(join(tmpdir(), "skills-sync-copies-"));
    await using _prepared = {
      [Symbol.asyncDispose]: async () => {
        await rm(preparedRoot, { recursive: true, force: true });
      },
    };
    const loaded = await loadInHouseState(home);
    if (loaded.isErr()) {
      fail(`FATAL: ${loaded.error.message}`);
      process.exitCode = 1;
      return;
    }
    const prepared = { root: preparedRoot, reused: new Map<string, string>() };
    const sources: NonNullable<InHouseState["sources"]> = {};
    const digestSource = sourceDigester();
    // Resolution/build configuration also invalidates previously discovered input lists.
    const configuration = [resolve(import.meta.dir, "skills-copy.ts")];
    for (const file of ["package.json", "bun.lock", "tsconfig.json"]) {
      const path = resolve(dotfiles, file);
      if (await Bun.file(path).exists()) configuration.push(path);
    }
    let bundled = 0;
    for (const name of inHouseNames) {
      const source = resolve(dotfiles, "agents/skills", name);
      const previous = loaded.value.sources?.[name];
      const inputs = [...(previous?.inputs ?? []), ...configuration];
      const digest = await digestSource(source, inputs);
      const deployed = loaded.value.skills[name];
      if (
        previous !== undefined &&
        digest !== undefined &&
        previous.digest === digest &&
        deployed !== undefined &&
        (await treeDigest(resolve(home, ".agents/skills", name))) ===
          deployed &&
        (await treeDigest(resolve(home, ".claude/skills", name))) === deployed
      ) {
        prepared.reused.set(name, resolve(home, ".agents/skills", name));
        sources[name] = previous;
        continue;
      }
      const target = resolve(preparedRoot, name);
      const built = await prepareSkillCopy(
        resolve(dotfiles, "agents/skills", name),
        target,
      );
      if (built.isErr()) {
        fail(`FATAL: ${built.error.message}`);
        process.exitCode = 1;
        return;
      }
      const entries = await skillEntries(source);
      bundled += entries.length;
      print(`prepared skill ${name} (${entries.length} entries)`);
      const sourceInputs = [...built.value.inputs, ...configuration];
      const sourceDigest = await digestSource(source, sourceInputs);
      if (sourceDigest === undefined) {
        fail(`FATAL: cannot digest source inputs for ${name}`);
        process.exitCode = 1;
        return;
      }
      sources[name] = { digest: sourceDigest, inputs: built.value.inputs };
      const failures = await unresolvedSkillImports(target);
      if (failures.length > 0) {
        fail(`FATAL: ${failures.join("\n")}`);
        process.exitCode = 1;
        return;
      }
    }
    print(`bundled entries: ${bundled}`);
    const stale = [...(await previousInHouseNames(home, dotfiles))].filter(
      (name) => !inHouseSet.has(name) && !names.includes(name),
    );
    for (const base of SKILL_HOMES) {
      const error = await syncInHouse(
        home,
        base,
        dotfiles,
        inHouseNames,
        false,
        prepared,
      );
      if (error !== undefined) {
        fail(`FATAL: ${error}`);
        process.exitCode = 1;
        return;
      }
    }

    const pluginError = await uninstallDotfilesPlugin(home, dotfiles, false);
    if (pluginError !== undefined) {
      fail(`FATAL: ${pluginError}`);
      process.exitCode = 1;
      return;
    }
    for (const base of SKILL_HOMES) {
      const error = await retireCopies(home, base, [
        ...stale,
        ...(await foldersInTheWay(home, base, names)),
      ]);
      if (error !== undefined) {
        fail(`FATAL: ${error}`);
        process.exitCode = 1;
        return;
      }
    }
    const stateError = await recordInHouseState(
      home,
      dotfiles,
      inHouseNames,
      prepared,
      sources,
    );
    if (stateError !== undefined) {
      fail(`FATAL: ${stateError}`);
      process.exitCode = 1;
      return;
    }
    print("in-house Claude and Codex copies are in sync");
  };
  return syncUnderLock();
}

if (import.meta.main) await runToExit(main);
