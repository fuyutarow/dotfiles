// PreToolUse gate (matcher: Bash), Claude Code and Codex — a command with a declared route is not
// run; the denial names the route. The routes live in tools/tool-tiers/src/command-routes.tsv, the
// same declaration zshenv's missing-command hint reads, so the hint (command absent) and this gate
// (command present, for example poppler pulled in as another formula's dependency) say the same.
// 2026-12-04: the owner chose pdf-oxide over poppler, and a hint alone left pdftotext usable
// wherever poppler happened to be installed.
//
// Only a segment that RUNS the command is denied (`pdftotext a.pdf`, `cd x && env pdftotext …`);
// naming it as an argument (`which pdftotext`, `mise run tool:which pdftotext`) passes.
//
// FAIL CLOSED (run.sh --fail-closed): an unreadable payload or routes file, or a runtime error,
// denies.

import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { Result } from "@dotfiles/shared/src/result.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { guardBash } from "#root/lib.ts";
import { effective, parseShell } from "#root/shell-syntax.ts";

const ROUTES = join(REPO_ROOT, "tools/tool-tiers/src/command-routes.tsv");

/** command → route, from the declaration's `command<TAB>route` rows. */
export function parseRoutes(text: string): Map<string, string> {
  return new Map(
    text.split("\n").flatMap((line) => {
      if (line.startsWith("#")) return [];
      const tab = line.indexOf("\t");
      return tab > 0 ? [[line.slice(0, tab), line.slice(tab + 1).trim()]] : [];
    }),
  );
}

/** Each routed command the shell command runs, with its route; empty when none runs. */
export function routedCommands(
  command: string,
  cwd: string,
  routes: ReadonlyMap<string, string>,
): string[] {
  const parsed = parseShell(command, cwd);
  if (parsed === undefined)
    // Not readable shell: a routed name as a whole word is denied, not guessed at.
    return [...routes].flatMap(([name, route]) =>
      new RegExp(`(^|[\\s;&|(])${name}(\\s|$)`, "u").test(command)
        ? [`${name} → ${route}`]
        : [],
    );
  return parsed.commands.flatMap((c) => {
    const name = effective(c)?.name;
    const route = name === undefined ? undefined : routes.get(name);
    return route === undefined ? [] : [`${name} → ${route}`];
  });
}

if (import.meta.main)
  await guardBash("command-routes", ({ command, cwd }) => {
    const routed = routedCommands(
      command,
      cwd,
      parseRoutes(readFileSync(ROUTES, "utf8")),
    );
    return Result.ok(
      routed.length === 0
        ? undefined
        : `use the declared route instead: ${routed.join("; ")}. (tools/tool-tiers/src/command-routes.tsv)`,
    );
  });
