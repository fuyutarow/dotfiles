// PreToolUse gate (matcher: Bash), Codex only — enforce a repo's Claude Code Bash deny rules for
// Codex, so one declaration binds every agent CLI.
//
// A repo declares what agents may not run in ONE place, its `.claude/settings.json`:
//   "permissions": { "deny": ["Bash(git:*)", "Bash(command git:*)", "Bash(env git:*)"] }
// Claude Code enforces that natively. Codex never reads the file, so before 2026-10-01 a Codex
// session ran git in jj repos (dotfiles, example-research) that ban it for agents. This hook reads the
// same rules and denies the same commands; Claude is not wired to it (hooks.toml vendors) —
// a second judgment over the same act would only print a second message.
//
// Matching, as Claude's: `Bash(<prefix>:*)` matches a command segment that is <prefix> or starts
// with "<prefix> "; `Bash(<exact>)` matches the segment exactly. Segments are split at shell
// operators (&& || ; | newline, subshell and substitution openers), so `cd x && git status` is
// caught. Other rule forms (paths, wildcards inside) are ignored here, not guessed at.
//
// Which repo: the nearest ancestor holding `.claude/settings.json`, from the session cwd AND
// from the cwd after the command's own `cd`s — a rule binds in the repo the session works in and
// in the repo the command steps into.
//
// FAIL CLOSED (run.sh --fail-closed): a hook error denies. An unreadable or malformed
// settings file is that repo's own fault and denies with its path.

import { Result } from "@dotfiles/shared/src/result.ts";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { bashCwd, CallUnjudged, guardBash } from "#root/lib.ts";
import { arr, at, str } from "#root/narrow.ts";
import { jsonOf, z } from "#root/zod.ts";
import {
  exists,
  fileFailure,
  type FileUnusable,
} from "@dotfiles/shared/src/files.ts";

type Rule = { text: string; prefix: string; exact: boolean };

const SEGMENT_SPLIT = /&&|\|\||[;|\n]|\$\(|`|\(|\)/u;

const isRepository = async (folder: string): Promise<boolean> =>
  (await exists(join(folder, ".jj"))) || (await exists(join(folder, ".git")));

async function settingsRoot(
  start: string,
): Promise<Result<string | null, FileUnusable>> {
  const result = await Result.tryPromise({
    try: () => stat(start),
    catch: fileFailure(start),
  });
  if (result.isErr() && result.error._tag === "FileUnusable")
    return Result.err(result.error);
  const st = result.isOk() ? result.value : null;
  let current = resolve(
    st !== null && !st.isDirectory() ? dirname(start) : start,
  );
  for (;;) {
    const settings = join(current, ".claude", "settings.json");
    const found = await Result.tryPromise({
      try: () => stat(settings),
      catch: fileFailure(settings),
    });
    // The sandbox of Claude Code leaves empty files of this name where a command ran, such as in /tmp.
    if (found.isOk() && (found.value.size > 0 || (await isRepository(current))))
      return Result.ok(current);
    // Rules that may be there and cannot be looked at are not taken as no rules.
    if (found.isErr() && found.error._tag === "FileUnusable")
      return Result.err(found.error);
    const parent = dirname(current);
    if (parent === current) return Result.ok(null);
    current = parent;
  }
}

// One deny entry as a rule; undefined for anything that is not a plain `Bash(...)` rule form.
function ruleOf(entry: unknown): Rule | undefined {
  const text = str(entry);
  const body =
    text === undefined ? undefined : /^Bash\((.+)\)$/u.exec(text)?.[1];
  if (text === undefined || body === undefined) return undefined;
  if (body.endsWith(":*"))
    return { text, prefix: body.slice(0, -2), exact: false };
  if (!body.includes("*")) return { text, prefix: body, exact: true };
  return undefined;
}

async function bashRules(root: string): Promise<Result<Rule[], CallUnjudged>> {
  const path = join(root, ".claude", "settings.json");
  const parsed = jsonOf(z.unknown()).safeParse(await readFile(path, "utf8"));
  const unread = (why: string) =>
    Result.err(new CallUnjudged({ message: `${path}: ${why}` }));
  if (!parsed.success)
    return unread(parsed.error.issues[0]?.message ?? "not valid JSON");
  const deny = at(parsed.data, "permissions", "deny");
  if (deny === undefined) return Result.ok([]);
  const list = arr(deny);
  if (list === undefined) return unread("permissions.deny is not a list");
  return Result.ok(
    list.flatMap((entry) => {
      const rule = ruleOf(entry);
      return rule === undefined ? [] : [rule];
    }),
  );
}

function hits(seg: string, rule: Rule): boolean {
  return (
    seg === rule.prefix || (!rule.exact && seg.startsWith(`${rule.prefix} `))
  );
}

export function matchingRules(command: string, rules: Rule[]): Rule[] {
  const hit = new Set<Rule>();
  for (const raw of command.split(SEGMENT_SPLIT)) {
    const seg = raw.trim().replaceAll(/\s+/gu, " ");
    if (seg === "") continue;
    for (const r of rules.filter((rule) => hits(seg, rule))) hit.add(r);
  }
  return [...hit];
}

async function jjAdvice(root: string, rules: Rule[]): Promise<string> {
  if (
    !(await exists(join(root, ".jj"))) ||
    !rules.some((r) => /\bgit\b/u.test(r.prefix))
  )
    return "";
  return (
    ". This is a colocated jj repo: read with `jj st`, `jj diff`, `jj log`; record with " +
    '`mise run commit -- -m "<msg>" -- <path>...`, publish with `mise run push`; sync with `mise run pull` ' +
    "(driving-jujutsu skill). mise tasks may use git internally; agents do not."
  );
}

await guardBash<CallUnjudged | FileUnusable>(
  "repo-deny",
  async ({ command, cwd, payload }) => {
    const roots = new Set<string>();
    for (const root of [
      await settingsRoot(cwd),
      await settingsRoot(bashCwd(payload)),
    ]) {
      if (root.isErr()) return Result.err(root.error);
      if (root.value !== null) roots.add(root.value);
    }
    // Every rule this command hits, in every repo it touches, in one denial: the caller rewrites the command once.
    const found: string[] = [];
    for (const root of roots) {
      const declared = await bashRules(root);
      if (declared.isErr()) return Result.err(declared.error);
      const rules = matchingRules(command, declared.value);
      if (rules.length === 0) continue;
      found.push(
        `${root}/.claude/settings.json denies ${rules.map((r) => r.text).join(", ")} for agents` +
          (await jjAdvice(root, rules)),
      );
    }
    return Result.ok(
      found.length === 0
        ? undefined
        : `${found.join(" | ")} ` +
            `(Claude enforces these rules natively; this hook applies them to Codex).`,
    );
  },
);
