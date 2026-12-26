// What root's script hands to the user of the box: the README's one line, and whether the box is rented.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test.each([
  ["no flag", [], ""],
  ["rented", ["--rented"], "1"],
] as const)(
  "the user runs mise bootstrap: %s",
  (label, args, rented) => {
    expect(label).toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), "bootstrap-linux-"));
    roots.push(root);
    for (const name of ["sed", "apt-get", "install", "chsh", "useradd", "id"])
      writeFileSync(join(root, name), "#!/bin/bash\nexit 0\n");
    writeFileSync(
      join(root, "sudo"),
      '#!/bin/bash\nprintf "%s\\0" "$@" > "$CAPTURE"\n',
    );
    for (const name of [
      "sed",
      "apt-get",
      "install",
      "chsh",
      "useradd",
      "id",
      "sudo",
    ])
      chmodSync(join(root, name), 0o755);
    const capture = join(root, "argv");
    const run = Bun.spawnSync(
      ["bash", join(REPO_ROOT, "tools/repo/bootstrap-linux.sh"), ...args],
      {
        env: {
          PATH: `${root}:/bin:/usr/bin`,
          CAPTURE: capture,
          DOTFILES_USER: "someone",
          DOTFILES_REPO: "/seed",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const argv = readFileSync(capture, "utf8").split("\0").slice(0, -1);
    expect(argv.slice(0, 4)).toStrictEqual([
      "-Hu",
      "someone",
      "env",
      `DOTFILES_RENTED=${rented}`,
    ]);
    expect(argv[6]).toContain(
      '/tmp/mise bootstrap --yes --from "$1" --from-dir ~/dotfiles',
    );
    expect(argv.at(-1)).toBe("/seed");
  },
  12_000,
);
