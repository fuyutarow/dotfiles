// `mise run lint:one-writer` — INV-8 (README → Design): data flows one way, declaration → render →
// deployed → runtime, and every file has ONE writer. This fails when a hand-written declaration
// carries content that a renderer owns, i.e. when a file has become the output of two writers:
//   - a hook command run through ~/.agents/hooks/run.sh inside a committed vendor file
//     (agents/claude/settings.json, agents/codex/hooks.json) — agents/hooks/hooks.toml owns those,
//     and tools/repo/render-home.ts wires them into the DEPLOYED copy;
//   - anything but the markers and their comment inside agents/claude/CLAUDE.md's roster block —
//     the agx roster (`agx worker roster --json`) supplies it via tools/repo/render-home.ts;
//   - a symlink in $HOME at a path render-home.ts writes (the old layout: the deployed file then
//     IS the declaration, and a tool writing it writes the repo).
// Consumer: `mise run lint` and tools/repo/tests/hook-registry.test.ts. Verdict lines; every
// violation is reported, not the first. Exit: 0 one writer each · 1 a violation · 2 FATAL.
// Zero-dep like render-home.ts; no argv, so no Cleye boundary (writing-bun-scripts BG1).
// Inputs: DOTFILES (default: this checkout), HOME (default: os.homedir()).

import { fileFailure, isLink } from "@dotfiles/shared/src/files.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result, errorMessage } from "@dotfiles/shared/src/result.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import { RENDERED } from "#root/config-registry.ts";
import { HooksConfigSchema, owned } from "#root/hook-registry.ts";
import {
  readDeclaration,
  skillFiles,
  thirdPartySkillFiles,
} from "#root/skills-declaration.ts";

const VendorFile = z.looseObject({
  hooks: HooksConfigSchema.optional(),
});

async function main(): Promise<number> {
  const root = process.env["DOTFILES"] ?? REPO_ROOT;
  const home = process.env["HOME"] ?? homedir();
  const violations: string[] = [];

  const declaration = await readDeclaration(root);
  if (declaration.isErr()) {
    violations.push(
      `agents/skills.thirdparty.toml: ${declaration.error.message}`,
    );
  } else {
    const files = await skillFiles(join(root, "agents/skills"));
    if (files.isErr()) violations.push(files.error.message);
    violations.push(
      ...thirdPartySkillFiles(files.unwrapOr([]), declaration.value).map(
        ({ path, skill }) =>
          `${path}: third-party skill "${skill}" reappeared under agents/skills`,
      ),
    );
  }

  for (const rel of [
    "agents/claude/settings.json",
    "agents/codex/hooks.json",
  ]) {
    const read = await Result.tryPromise({
      try: () => readFile(join(root, rel), "utf8"),
      catch: fileFailure(rel),
    });
    const config = read.isOk()
      ? jsonOf(VendorFile).safeParse(read.value)
      : undefined;
    if (config?.success !== true) {
      process.stderr.write(
        `FATAL: ${rel}: ${read.isOk() ? (config?.error.message ?? "") : errorMessage(read.error)}\n`,
      );
      return 2;
    }
    violations.push(
      ...Object.entries(config.data.hooks ?? {}).flatMap(([event, groups]) =>
        groups
          .flatMap((g) => g.hooks)
          .filter((h) => owned(h))
          .map(
            (h) =>
              `${rel}: ${event} runs ${JSON.stringify(h["command"])} — agents/hooks/hooks.toml owns it; delete it here`,
          ),
      ),
    );
  }

  const BEGIN = "<!-- roster:begin -->";
  const END = "<!-- roster:end -->";
  const md = await readFile(join(root, "agents/claude/CLAUDE.md"), "utf8");
  const b = md.indexOf(BEGIN);
  const e = md.indexOf(END);
  if (b < 0 || e < b) {
    violations.push(
      `agents/claude/CLAUDE.md: markers ${BEGIN} … ${END} missing — render-home.ts has nowhere to put the roster`,
    );
  } else {
    const inside = md
      .slice(b + BEGIN.length, e)
      .split("\n")
      .filter((l) => l.trim() !== "" && !/^<!--.*-->$/u.test(l.trim()));
    if (inside.length > 0)
      violations.push(
        `agents/claude/CLAUDE.md: ${inside.length} line(s) inside the roster block — render-home.ts projects the agx roster; leave only the markers`,
      );
  }

  for (const rel of RENDERED.map((r) => r.dest)) {
    const p = join(home, rel);
    const linked = await isLink(p);
    if (linked.isErr()) violations.push(`~/${rel}: ${linked.error.message}`);
    else if (linked.value)
      violations.push(
        `~/${rel}: a symlink — render-home.ts writes this file; run mise run link:dots`,
      );
  }

  for (const v of violations) process.stdout.write(`two writers: ${v}\n`);
  if (violations.length === 0)
    process.stdout.write("one writer: every checked file has exactly one\n");
  return violations.length > 0 ? 1 : 0;
}

process.exitCode = await main();
