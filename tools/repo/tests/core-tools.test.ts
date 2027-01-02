import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreCommands, corePathProblems } from "#root/core-tools.ts";

// A WSL declaration is an os = "linux" entry, which no other system reads.
const linuxTest = test.skipIf(process.platform !== "linux");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "core-brew-"));
  roots.push(root);
  return root;
}
function exe(path: string): void {
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  // executable-ok: the check judges where a command's real file is, which a link would change
  chmodSync(path, 0o755);
}

test("core commands include agx and semlint on every host", async () => {
  const root = fixture();
  writeFileSync(
    join(root, "mise.toml"),
    '[bootstrap.packages]\n"brew:fuyutarow/tap/agx" = "latest"\n"brew:fuyutarow/tap/semlint" = "latest"\n',
  );
  expect(await coreCommands(root, { isWsl: false })).toStrictEqual([
    "agx",
    "semlint",
  ]);
  expect(await coreCommands(root, { isWsl: true })).toStrictEqual([
    "agx",
    "semlint",
  ]);
});

test("doctor command paths require agx and semlint under the Homebrew prefix", async () => {
  const home = fixture();
  const prefix = join(home, "brew");
  const bin = join(prefix, "bin");
  mkdirSync(bin, { recursive: true });
  for (const command of ["brew", "agx", "semlint"]) exe(join(bin, command));
  expect(await corePathProblems(["agx", "semlint"], prefix, bin)).toStrictEqual(
    [],
  );
  expect(
    await corePathProblems(["agx", "semlint"], prefix, "/usr/bin"),
  ).toHaveLength(2);
});
test("core provenance rejects legacy shadowing and an outside-target symlink", async () => {
  const root = fixture();
  const prefix = join(root, "brew");
  const old = join(root, "old");
  mkdirSync(prefix);
  mkdirSync(old);
  exe(join(prefix, "bat"));
  mkdirSync(join(prefix, "bin"));
  exe(join(prefix, "bin/brew"));
  exe(join(old, "bat"));
  expect(await corePathProblems(["bat"], prefix, prefix)).toStrictEqual([]);
  expect(
    await corePathProblems(["bat"], prefix, `${old}:${prefix}`),
  ).toHaveLength(1);
  symlinkSync(join(old, "bat"), join(prefix, "bun"));
  expect(await corePathProblems(["bun"], prefix, prefix)).toHaveLength(1);
});
test("quiet zshenv uses the rendered prefix in both shell modes", () => {
  const home = fixture();
  const prefix = join(home, "brew");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(join(home, ".config/dotfiles"), { recursive: true });
  exe(join(prefix, "bin/brew"));
  exe(join(prefix, "bin/bun"));
  writeFileSync(join(home, ".config/dotfiles/brew-prefix"), `${prefix}\n`);
  const source = join(REPO_ROOT, "config/zsh/zshenv");
  for (const mode of ["-fc", "-fic"]) {
    const result = Bun.spawnSync(
      ["zsh", mode, 'source "$SOURCE"; command -v bun'],
      {
        env: { HOME: home, PATH: "/usr/bin:/bin", SOURCE: source },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`${prefix}/bin/bun\n`);
  }
});
test("command count includes extra runtime entrypoints", async () => {
  const root = fixture();
  writeFileSync(
    join(root, "mise.toml"),
    '[bootstrap.packages]\n"brew:bun" = "latest"\n"brew:uv" = "latest"\n"brew:rustup" = "latest"\n',
  );
  expect(await coreCommands(root)).toStrictEqual([
    "bun",
    "bunx",
    "uv",
    "uvx",
    "rustup",
    "cargo",
  ]);
});

linuxTest(
  "WSL core command inventory includes the Homebrew Codex cask [needs Linux]",
  async () => {
    const root = fixture();
    const prefix = join(root, "brew");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    exe(join(prefix, "bin/brew"));
    exe(join(prefix, "bin/codex"));
    writeFileSync(
      join(root, "mise.toml"),
      '[bootstrap.packages]\n"brew-cask:codex" = { os = "linux", env = "wsl" }\n',
    );
    expect(await coreCommands(root, { isWsl: true })).toStrictEqual(["codex"]);
    expect(
      await corePathProblems(["codex"], prefix, join(prefix, "bin")),
    ).toStrictEqual([]);
    expect(await coreCommands(root, { isWsl: false })).toStrictEqual([]);
  },
);

test("every declared core command is named once", async () => {
  const commands = await coreCommands(REPO_ROOT, {
    isWsl: false,
  });
  // The property, not a count: a count restates mise.toml and went stale with every edit.
  expect(new Set(commands).size).toBe(commands.length);
  expect(commands.filter((name) => /^bunx?$/u.test(name))).toStrictEqual([
    "bun",
    "bunx",
  ]);
  expect(commands.filter((name) => name.includes("/"))).toStrictEqual([]);
});
