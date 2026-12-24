// `mise run lint:bash`: a shell script over 12 lines may not be added, and one that exists may not grow.
// Compared with the newest alpha@origin this work rests on, so growth spread over several commits is seen, and only files
// that differ are read. Exit: 0 clean; 1 findings; 2 the comparison is not possible.
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { cli } from "cleye";
import {
  physicalLines,
  shellExempt,
  shellFile,
  shellGrowth,
  shellRemedy,
  SHELL_LIMIT,
} from "@dotfiles/shared/src/no-new-bash.ts";
import {
  changedFiles,
  commitId,
  jj,
} from "@dotfiles/standard-presets/publishing/publish.ts";

/** A symlink is its declaration, never its target's text. */
async function textNow(root: string, path: string): Promise<string | null> {
  const at = join(root, path);
  const entry = await lstat(at).catch(() => null);
  if (entry === null || entry.isDirectory()) return null;
  return entry.isSymbolicLink() ? readlink(at) : Bun.file(at).text();
}

export async function shellFindings(
  root: string,
  base: string,
): Promise<string[]> {
  const files = await changedFiles(root, ["--from", base, "--to", "@"]);
  const known = new Set(
    (await jj(root, ["file", "list", "-r", base])).split("\n"),
  );
  const findings: string[] = [];
  const added: { path: string; lines: number }[] = [];
  for (const { from, to } of files) {
    const now = await textNow(root, to);
    if (now === null || !shellFile(to, now)) continue;
    // A moved file is compared with itself under its old name; a copy is a new file.
    const moved = from === to || (await textNow(root, from)) === null;
    const before =
      moved && known.has(from)
        ? await jj(root, [
            "file",
            "show",
            "-r",
            base,
            "--",
            `root-file:${JSON.stringify(from)}`,
          ])
        : null;
    const lines = physicalLines(now);
    if (before === null && !shellExempt(before, now))
      added.push({ path: to, lines });
    if (lines > SHELL_LIMIT && shellGrowth(to, before, now))
      findings.push(
        `${to}: shell script exceeds ${SHELL_LIMIT} lines and was added or grew. ${shellRemedy()}`,
      );
  }
  const total = added.reduce((sum, file) => sum + file.lines, 0);
  if (added.length >= 2 && total > SHELL_LIMIT)
    findings.push(
      `new shell files add ${total} lines across ${added.length} files. ${shellRemedy()}`,
    );
  return findings;
}

if (import.meta.main) {
  const parsed = cli({
    name: "lint-no-new-bash",
    strictFlags: true,
    parameters: [],
  });
  const root = (await jj(process.cwd(), ["root"])).trim();
  const base = await commitId(root, "heads(::@ & ::alpha@origin)");
  if (parsed._.length > 0 || base === "") {
    process.stderr.write(
      parsed._.length > 0
        ? "lint:bash: takes no arguments\n"
        : "lint:bash: no common commit with alpha@origin\n",
    );
    process.exitCode = 2;
  } else {
    const findings = await shellFindings(root, base);
    process.stdout.write(
      `${[...findings, `lint:bash: ${findings.length} finding(s)`].join("\n")}\n`,
    );
    process.exitCode = findings.length === 0 ? 0 : 1;
  }
}
