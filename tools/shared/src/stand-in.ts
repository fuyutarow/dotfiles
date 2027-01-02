// Stand-in programs for tests. macOS checks every newly written executable at its first launch (0.35 s each, one at a
// time for the whole machine), but not a link to a file that it checked before. So a stand-in is a link to one launcher
// per test run, and its program is a plain file beside it, `<path>.body`, which the interpreter of its first line reads.
// A program that looks at `$0` therefore sees `<path>.body`.

import { link, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exists } from "#src/files.ts";

// Builtins and absolute paths only: it works with an empty PATH. `exec` keeps the pid, signals, stdin and exit code.
// The first line is split into words, so `#!/usr/bin/env -S bun run` starts as the kernel would start it on macOS.
const LAUNCHER = `#!/bin/sh
line=
IFS= read -r line < "$0.body"
case $line in
  '#!'*) line=\${line#??} ;;
  *) line=/bin/sh ;;
esac
body=$0.body
unset IFS
set -f
exec $line "$body" "$@"
`;

/** The launcher of this run, made once: never rewritten, for a new file is checked again. */
async function launcher(): Promise<string> {
  // Not imported from test-tmp.ts: importing that module installs the test preload.
  const root = process.env["DOTFILES_TEST_RUN_DIR"] ?? tmpdir();
  const path = join(root, `stand-in-launcher-${Bun.hash(LAUNCHER)}`);
  if (await exists(path)) return path;
  const draft = `${path}.${crypto.randomUUID()}`;
  await writeFile(draft, LAUNCHER, { mode: 0o755 });
  // A link, unlike a rename, never replaces the launcher that another process put there first.
  await link(draft, path).catch(async () => {
    // With no launcher there, the link failed for another reason: the second try rejects with it.
    if (!(await exists(path))) await link(draft, path);
  });
  await rm(draft);
  return path;
}

/** Put the program `text` at `path`, as an executable script would be; a second call replaces the program. */
export async function standIn(path: string, text: string): Promise<void> {
  const target = await launcher();
  await mkdir(dirname(path), { recursive: true });
  // Both are renamed into place: a program that is starting reads the old text or the new one, never a part.
  const draft = `${path}.${crypto.randomUUID()}`;
  await writeFile(draft, text);
  await rename(draft, `${path}.body`);
  await symlink(target, draft);
  await rename(draft, path);
}
