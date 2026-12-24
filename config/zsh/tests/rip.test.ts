// A delete must not need the space of what it deletes: rip has to move, also into a bin that never saw the folder.
import { afterEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(
    homes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
  );
});

test.skipIf(Bun.which("rip") === null || Bun.which("zsh") === null)(
  "the rip function moves a folder whose parent the bin does not have, hard links included",
  async () => {
    // Not below /tmp: the function refuses a bin on tmpfs.
    await mkdir(join(homedir(), ".cache"), { recursive: true });
    const base = await mkdtemp(join(homedir(), ".cache/rip-function-"));
    homes.push(base);
    const bin = join(base, "bin");
    const target = join(base, "a b/packages");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "file"), "x");
    await link(join(target, "file"), join(target, "shared"));
    const before = await stat(join(target, "file"));
    const definition = /^rip\(\) \{\n[\s\S]*?^\}$/mu.exec(
      await Bun.file(join(REPO_ROOT, "config/zsh/aliases.zsh")).text(),
    )?.[0];
    const run = Bun.spawnSync(
      ["zsh", "-fc", `${definition}\nrip "$1"`, "zsh", target],
      { env: { ...process.env, GRAVEYARD: bin, RIP_GRAVEYARD: bin } },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const after = await stat(join(bin, target, "file"));
    expect(after.ino).toBe(before.ino);
    expect(after.nlink).toBe(2);
  },
);
