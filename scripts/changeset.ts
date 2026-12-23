import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import {
  Result,
  TaggedError,
  errorMessage,
} from "@dotfiles/shared/src/result.ts";
import { access as accessPath } from "node:fs/promises";

import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cli } from "cleye";
import { z } from "@dotfiles/hooks/zod.ts";

const pathExists = (path: Parameters<typeof accessPath>[0]) =>
  accessPath(path).then(
    () => true,
    () => false,
  );

const BumpSchema = z.enum(["patch", "minor", "major"]);

export const ChangesetSchema = z.strictObject({
  bump: BumpSchema,
  entry: z
    .string()
    .trim()
    .min(1, "entry must not be empty")
    .refine((entry) => !/[\r\n]/u.test(entry), "entry must be one line")
    .refine(
      (entry) => !entry.startsWith("-") && !entry.startsWith("#"),
      "entry must be plain text, not a Markdown bullet or heading",
    ),
});

export type Changeset = z.infer<typeof ChangesetSchema>;

/** A changeset file does not follow the canonical form; the message says which line. */
export class ChangesetMalformed extends TaggedError("ChangesetMalformed")<{
  message: string;
}> {}

/** A changeset could not be written: its tool, bump, entry or target is refused. */
export class ChangesetNotWritten extends TaggedError("ChangesetNotWritten")<{
  message: string;
}> {}

export function parseChangeset(
  text: string,
): Result<Changeset, ChangesetMalformed> {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();

  const hasOpeningDelimiter = lines[0] === "---";
  if (hasOpeningDelimiter) lines.shift();

  const bumpLine = lines.shift();
  if (bumpLine === undefined || !bumpLine.startsWith("bump: "))
    return Result.err(
      new ChangesetMalformed({ message: "expected bump: patch|minor|major" }),
    );
  const bump = BumpSchema.safeParse(bumpLine.slice("bump: ".length));
  if (!bump.success)
    return Result.err(
      new ChangesetMalformed({
        message: "bump must be patch, minor, or major",
      }),
    );

  if (hasOpeningDelimiter && lines.shift() !== "---")
    return Result.err(
      new ChangesetMalformed({
        message: "expected closing --- delimiter after bump",
      }),
    );
  if (lines[0] === "") lines.shift();

  const checked = ChangesetSchema.safeParse({
    bump: bump.data,
    entry: lines.join("\n"),
  });
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return Result.err(
      new ChangesetMalformed({
        message: issue?.message ?? "invalid changeset",
      }),
    );
  }
  return Result.ok(checked.data);
}

/** The canonical Markdown form retained by the repository formatter. */
export function formatChangeset(changeset: Changeset): string {
  return `---\nbump: ${changeset.bump}\n---\n\n${changeset.entry}\n`;
}

export function changesetDiagnostic(path: string, reason: string): string {
  return `${path}: ${reason}; create a correct changeset with mise run changeset -- <tool> <patch|minor|major> "<entry>"`;
}

function slugOf(entry: string): string {
  const slug = entry
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
    .slice(0, 64)
    .replace(/-$/u, "");
  return slug.length === 0 ? "change" : slug;
}

async function uniqueSlug(changesDir: string, base: string): Promise<string> {
  let slug = base;
  let suffix = 2;
  while (await pathExists(join(changesDir, `${slug}.md`))) {
    slug = `${base}-${suffix}`;
    suffix++;
  }
  return slug;
}

export async function writeChangeset(
  root: string,
  tool: string,
  bump: string,
  entry: string,
): Promise<Result<string, ChangesetNotWritten>> {
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(tool))
    return Result.err(
      new ChangesetNotWritten({ message: `invalid tool name: ${tool}` }),
    );
  const checked = ChangesetSchema.safeParse({ bump, entry });
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return Result.err(
      new ChangesetNotWritten({
        message: issue?.message ?? "invalid changeset",
      }),
    );
  }

  const toolsRoot = join(root, "tools");
  const toolPath = join(toolsRoot, tool);
  if (!(await pathExists(toolPath)))
    return Result.err(
      new ChangesetNotWritten({
        message: `unknown tool directory: tools/${tool}`,
      }),
    );
  const toolInfo = await Result.tryPromise({
    try: async () => stat(toolPath),
    catch: (error) => new ChangesetNotWritten({ message: errorMessage(error) }),
  });
  if (toolInfo.isErr()) return Result.err(toolInfo.error);
  if (!toolInfo.value.isDirectory())
    return Result.err(
      new ChangesetNotWritten({
        message: `unknown tool directory: tools/${tool}`,
      }),
    );

  const changesDir = join(toolPath, ".changes");
  const written = await Result.tryPromise({
    try: async () => {
      await mkdir(changesDir, { recursive: true });
      const slug = await uniqueSlug(changesDir, slugOf(checked.data.entry));
      const path = join(changesDir, `${slug}.md`);
      await writeFile(path, formatChangeset(checked.data), { flag: "wx" });
      return `tools/${tool}/.changes/${slug}.md`;
    },
    catch: (error) => new ChangesetNotWritten({ message: errorMessage(error) }),
  });
  if (written.isErr()) return Result.err(written.error);
  return Result.ok(written.value);
}

if (import.meta.main) {
  const parsed = cli({
    name: "changeset",
    parameters: ["<tool>", "<bump>", "<entry>"],
    strictFlags: true,
  });
  if (parsed._.length !== 3) {
    process.stderr.write(
      'FATAL: usage: mise run changeset -- <tool> <patch|minor|major> "<entry>"\n',
    );
    process.exitCode = 2;
  } else
    writeResult(
      await writeChangeset(
        REPO_ROOT,
        String(parsed._[0]),
        String(parsed._[1]),
        String(parsed._[2]),
      ),
    );
}

function writeResult(result: Result<string, ChangesetNotWritten>): void {
  if (result.isErr()) {
    process.stderr.write(`FATAL: ${result.error.message}\n`);
    process.exitCode = 2;
  } else process.stdout.write(`WROTE ${result.value}\n`);
}
