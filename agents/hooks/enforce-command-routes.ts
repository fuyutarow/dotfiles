// PreToolUse gate (matcher: Bash), Claude Code and Codex — a command with a declared route is not
// run; the denial names the route. The routes live in tools/tool-tiers/src/command-routes.tsv.
// 2026-12-04: the owner chose pdf-oxide over poppler, and a hint alone left pdftotext usable
// wherever poppler happened to be installed.
//
// This sees only what Bash itself starts: `pdftotext a.pdf`, `cd x && env pdftotext …`, and a package
// that `uv run --with`, `uvx` or `pip install` fetches for one use. What a script starts is answered by
// replaced-command.ts, on PATH under the name. Naming one as an argument (`which pdftotext`,
// `command -v pdftotext`) passes, and so does `uv add`: what a repository depends on is its own affair.
//
// FAIL CLOSED (run.sh --fail-closed): an unreadable payload or routes file, or a runtime error,
// denies.

import { Result } from "@dotfiles/shared/src/result.ts";
import { readRoutes } from "@dotfiles/tool-tiers/src/command-routes.ts";
import { guardBash } from "#root/lib.ts";
import { effective, parseShell } from "#root/shell-syntax.ts";

/** Commands that fetch Python packages for one use. */
const FETCHES =
  /^(?:uvx|uv (?:run|tool|pip install)|(?:python[\d.]* -m )?pip[\d.]* install) /u;

/** The rows that a command's words may name: python:pypdf2 for `--with=numpy,PyPDF2[crypto]>=3`, as the index spells it. */
function fetched(words: string[]): string[] {
  if (!FETCHES.test(words.join(" "))) return [];
  return words
    .flatMap((word) => word.replace(/^--[\w-]+=/u, "").split(","))
    .map((word) => /^[\w.-]+/u.exec(word)?.[0] ?? "")
    .map((name) => `python:${name.toLowerCase().replaceAll(/[-_.]+/gu, "-")}`);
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
    const outer = effective(c, "uv");
    const names = [
      effective(c)?.name ?? "",
      ...(outer === undefined ? [] : fetched([outer.name, ...outer.args])),
    ];
    return [...new Set(names)].flatMap((name) => {
      const route = routes.get(name);
      return route === undefined ? [] : [`${name} → ${route}`];
    });
  });
}

if (import.meta.main)
  await guardBash("command-routes", async ({ command, cwd }) => {
    const routed = routedCommands(command, cwd, await readRoutes());
    return Result.ok(
      routed.length === 0
        ? undefined
        : `use the declared route instead: ${routed.join("; ")}. (tools/tool-tiers/src/command-routes.tsv)`,
    );
  });
