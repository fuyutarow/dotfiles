import { lstat, readFile, readlink, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";
import {
  entryExists,
  fileFailure,
  type FileFailure,
} from "@dotfiles/shared/src/files.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

const SkillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const SourceName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);

const DeclarationSchema = z.strictObject({
  cli_version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  skills: z
    .array(z.strictObject({ source: SourceName, skill: SkillName }))
    .default([]),
});

const SkillLockSchema = z.looseObject({
  skills: z.record(z.string(), z.unknown()),
});

export type ThirdPartySkill = z.infer<typeof DeclarationSchema>;
export type SkillLock = z.infer<typeof SkillLockSchema>;
export type SkillFile = { path: string; content: string };

export const DECLARATION_PATH = "agents/skills.thirdparty.toml";

/** The skills declaration cannot be read, parsed or validated. */
export class DeclarationRefused extends TaggedError("DeclarationRefused")<{
  message: string;
}> {}

/** The skills lock cannot be read, parsed or validated. */
export class SkillLockRefused extends TaggedError("SkillLockRefused")<{
  message: string;
}> {}

/** An in-house skill carries a vendor UI scaffold (a nested agents/ entry). */
export class SkillLayoutRefused extends TaggedError("SkillLayoutRefused")<{
  message: string;
}> {}

export function parseDeclaration(
  text: string,
): Result<ThirdPartySkill, DeclarationRefused> {
  const toml = Result.try({
    try: () => ((source: string) => Bun.TOML.parse(source))(text),
    catch: (cause: unknown) =>
      new DeclarationRefused({
        message: `invalid TOML: ${errorMessage(cause)}`,
      }),
  });
  if (toml.isErr()) return Result.err(toml.error);

  const parsed = DeclarationSchema.safeParse(toml.value);
  if (!parsed.success)
    return Result.err(
      new DeclarationRefused({
        message: `invalid declaration: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
      }),
    );

  const names = parsed.data.skills.map((entry) => entry.skill);
  if (new Set(names).size !== names.length)
    return Result.err(
      new DeclarationRefused({
        message: "invalid declaration: skill names must be unique",
      }),
    );

  return Result.ok(parsed.data);
}

export async function readDeclaration(
  root: string,
): Promise<Result<ThirdPartySkill, DeclarationRefused>> {
  const declared = resolve(root, DECLARATION_PATH);
  const file = await Result.tryPromise({
    try: () => readFile(declared, "utf8"),
    catch: fileFailure(declared),
  });
  return file.isErr()
    ? Result.err(
        new DeclarationRefused({
          message: `${DECLARATION_PATH}: ${errorMessage(file.error)}`,
        }),
      )
    : parseDeclaration(file.value);
}

export function formatDeclaration(declaration: ThirdPartySkill): string {
  const rows = declaration.skills
    .map(
      ({ source, skill }) =>
        `\n[[skills]]\nsource = ${JSON.stringify(source)}\nskill = ${JSON.stringify(skill)}`,
    )
    .join("\n");
  return `cli_version = ${JSON.stringify(declaration.cli_version)}\n${rows}\n`;
}

export function parseSkillLock(
  text: string,
): Result<SkillLock, SkillLockRefused> {
  const parsed = jsonOf(SkillLockSchema).safeParse(text);
  if (!parsed.success)
    return Result.err(
      new SkillLockRefused({
        message: `invalid skills lock: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
      }),
    );
  return Result.ok(parsed.data);
}

/** No folder or no SKILL.md is nothing to list; one that cannot be read is a failure, so no check passes over it. */
export async function skillFiles(
  skillsDir: string,
): Promise<Result<SkillFile[], FileFailure>> {
  const listing = await Result.tryPromise({
    try: () => readdir(skillsDir, { withFileTypes: true }),
    catch: fileFailure(skillsDir),
  });
  if (listing.isErr())
    return listing.error._tag === "FileAbsent"
      ? Result.ok([])
      : Result.err(listing.error);
  const files = await Promise.all(
    listing.value
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map(async (entry) => {
        const path = resolve(skillsDir, entry.name, "SKILL.md");
        const content = await Result.tryPromise({
          try: () => readFile(path, "utf8"),
          catch: fileFailure(path),
        });
        return content.map((text) => ({ path, content: text }));
      }),
  );
  const unusable = files
    .flatMap((file) => (file.isErr() ? [file.error] : []))
    .find((failure) => failure._tag === "FileUnusable");
  if (unusable !== undefined) return Result.err(unusable);
  return Result.ok(files.flatMap((file) => (file.isOk() ? [file.value] : [])));
}

/** True for a directory that holds only node_modules. Retiring a skill that had a package removes its
 * tracked files, but the untracked install stays in every checkout, the lander's included. */
export async function isInstallResidue(directory: string): Promise<boolean> {
  const entries = await readdir(directory);
  return entries.length === 1 && entries[0] === "node_modules";
}

/** In-house skills have no vendor-specific agents/ scaffold, including links or empty entries. */
export async function skillLayoutRefusal(
  skill: string,
): Promise<SkillLayoutRefused | undefined> {
  const path = resolve(skill, "agents");
  return (await entryExists(path))
    ? new SkillLayoutRefused({
        message: `${path}: nested agents/ entries are forbidden in in-house skills; remove the vendor UI scaffold`,
      })
    : undefined;
}

export async function inHouseLayoutRefusals(
  skillsDir: string,
): Promise<SkillLayoutRefused[]> {
  const listing = await Result.tryPromise({
    try: () => readdir(skillsDir, { withFileTypes: true }),
    catch: fileFailure(skillsDir),
  });
  if (listing.isErr())
    return listing.error._tag === "FileAbsent"
      ? []
      : [
          new SkillLayoutRefused({
            message: `${skillsDir}: ${listing.error.message}`,
          }),
        ];
  const refusals = await Promise.all(
    listing.value
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => skillLayoutRefusal(resolve(skillsDir, entry.name))),
  );
  return refusals.flatMap((refusal) =>
    refusal === undefined ? [] : [refusal],
  );
}

function frontmatterName(content: string): string | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)?.[1];
  if (block === undefined) return undefined;
  const value = /^name:\s*["']?([a-z0-9][a-z0-9-]{0,63})["']?\s*$/mu.exec(
    block,
  )?.[1];
  return value;
}

export function thirdPartySkillFiles(
  files: readonly SkillFile[],
  declaration: ThirdPartySkill,
): { path: string; skill: string }[] {
  const names = new Set(declaration.skills.map((entry) => entry.skill));
  return files.flatMap((file) => {
    const name = frontmatterName(file.content);
    return name !== undefined && names.has(name)
      ? [{ path: file.path, skill: name }]
      : [];
  });
}

export async function isSymlink(path: string): Promise<boolean> {
  return (
    (
      await Result.tryPromise({
        try: () => lstat(path),
        catch: fileFailure(path),
      })
    )
      .map((info) => info.isSymbolicLink())
      // Unreadable reads as "not a link", so it is never taken over as one of ours.
      .unwrapOr(false)
  );
}

async function canonicalPath(
  path: string,
): Promise<Result<string | undefined, FileFailure>> {
  const absolute = resolve(path);
  const direct = await Result.tryPromise({
    try: () => realpath(absolute),
    catch: fileFailure(absolute),
  });
  if (direct.isOk()) return Result.ok(direct.value);
  if (direct.error._tag === "FileUnusable") return Result.err(direct.error);
  const link = await Result.tryPromise({
    try: () => readlink(absolute),
    catch: fileFailure(absolute),
  });
  if (link.isOk()) {
    const target = isAbsolute(link.value)
      ? link.value
      : resolve(dirname(absolute), link.value);
    return (await canonicalPath(target)).map(
      (found) => found ?? resolve(target),
    );
  }
  return link.error._tag === "FileAbsent"
    ? Result.ok(undefined)
    : Result.err(link.error);
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

async function repositoryAncestor(path: string): Promise<string | undefined> {
  let current = path;
  for (;;) {
    if (
      (await entryExists(resolve(current, ".git"))) ||
      (await entryExists(resolve(current, ".jj")))
    )
      return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Detects both this checkout and other repo targets the pinned CLI must not write through. */
export async function resolvesIntoRepository(
  path: string,
  root: string,
): Promise<boolean> {
  const found = await canonicalPath(path);
  const rootFound = await canonicalPath(root);
  // A path that cannot be followed may lead into a repository: nothing is written through it.
  if (found.isErr() || rootFound.isErr()) return true;
  const resolved = found.value;
  if (resolved === undefined) return false;
  const rootPath = rootFound.value ?? resolve(root);
  if (isWithin(rootPath, resolved)) return true;
  return (
    (await isSymlink(path)) &&
    (await repositoryAncestor(resolved)) !== undefined
  );
}

/** Only an individual link to its namesake source in this checkout can be taken over. */
export async function isOwnInHouseLink(
  path: string,
  root: string,
  name: string,
): Promise<boolean> {
  if (!(await isSymlink(path))) return false;
  const checkout = await canonicalPath(root);
  const target = await Result.tryPromise({
    try: () => realpath(path),
    catch: fileFailure(path),
  });
  // Absent or unreadable, the link is not shown to be ours, so it is not taken over.
  if (target.isErr() || checkout.isErr() || checkout.value === undefined)
    return false;
  return target.value === resolve(checkout.value, "agents/skills", name);
}

export function skillCliArgs(
  version: string,
  source: string,
  names: readonly string[],
): string[] {
  return [
    "bunx",
    "--bun",
    "--yes",
    `skills@${version}`,
    "add",
    source,
    ...names.flatMap((name) => ["--skill", name]),
    "-g",
    "--agent",
    "claude-code",
    "codex",
    "--copy",
    "-y",
  ];
}

export async function homePathRefusals(
  home: string,
  root: string,
  names: readonly string[],
  inHouseNames: readonly string[] = [],
): Promise<string[]> {
  const paths = [
    `${home}/.agents/skills`,
    `${home}/.agents/.skill-lock.json`,
    `${home}/.claude/skills`,
    ...names.flatMap((name) => [
      `${home}/.agents/skills/${name}`,
      `${home}/.claude/skills/${name}`,
    ]),
  ];
  const allowed = new Set(
    (
      await Promise.all(
        inHouseNames.flatMap((name) =>
          [".agents/skills", ".claude/skills"].map(async (base) => {
            const path = resolve(home, base, name);
            return (await isOwnInHouseLink(path, root, name))
              ? path
              : undefined;
          }),
        ),
      )
    )
      .filter((path) => path !== undefined)
      .map((path) => resolve(path)),
  );
  const unsafe = (
    await Promise.all(
      [...new Set(paths)].map(async (path) =>
        !allowed.has(resolve(path)) &&
        (await resolvesIntoRepository(path, root))
          ? path
          : undefined,
      ),
    )
  ).filter((path) => path !== undefined);
  if (unsafe.length === 0) return [];
  const more =
    unsafe.length > 1 ? ` (and ${unsafe.length - 1} more path(s))` : "";
  return [
    `Refusing: ${unsafe[0]}${more} resolves into a repository; run mise run skills:migrate`,
  ];
}

export function toolLockPath(home: string): string {
  return resolve(home, ".agents/.skill-lock.json");
}

export async function readToolLock(
  home: string,
): Promise<Result<SkillLock, SkillLockRefused>> {
  const path = toolLockPath(home);
  // A fresh machine's missing lock is empty, not unreadable.
  const contents = await Result.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: fileFailure(path),
  });
  if (contents.isOk()) return parseSkillLock(contents.value);
  return contents.error._tag === "FileAbsent"
    ? Result.ok({ skills: {} })
    : Result.err(
        new SkillLockRefused({
          message: `${path}: ${contents.error.message}`,
        }),
      );
}
