import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandsForFormula, readToolCommandMap } from "#src/tool-commands.ts";
import {
  absentFormulas,
  brewEntries,
  getTool,
  parseBrewEntries,
  toolDeclaration,
  type ToolHost,
} from "#src/tool-tiers.ts";

const roots: string[] = [];
const linux: ToolHost = { isMac: false, isLinux: true, isWsl: false };
const wsl: ToolHost = { isMac: false, isLinux: true, isWsl: true };
const mac: ToolHost = { isMac: true, isLinux: false, isWsl: false };

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "tool-tiers-"));
  roots.push(root);
  writeFileSync(
    join(root, "mise.toml"),
    '[tools]\nbun = "1.5.0"\n[bootstrap.packages]\n"brew:bun" = "latest"\n"brew-cask:codex" = { os = "linux", env = "wsl" }\n',
  );
  writeFileSync(
    join(root, "mise.ondemand.toml"),
    '[bootstrap.packages]\n"brew:bubblewrap" = { os = "linux" }\n"brew:git-delta" = { os = "macos" }\n"brew:git-lfs" = "latest"\n"brew-cask:maccy" = { os = "macos" }\n',
  );
  return root;
}

test("command map lookup retains default, qualified, and missing formula behavior", async () => {
  const map = await readToolCommandMap();
  expect(await commandsForFormula("rustup")).toContain("cargo");
  expect(await commandsForFormula("neovim")).toStrictEqual(["nvim"]);
  expect(
    await commandsForFormula("tap/name/unknown-formula", map),
  ).toStrictEqual(["unknown-formula"]);
  expect(
    await readToolCommandMap(join(fixture(), "missing-map")).then(
      () => false,
      () => true,
    ),
  ).toBe(true);
});

test("tool declarations resolve tier and formula while honoring OS guards", async () => {
  const root = fixture();
  expect(await toolDeclaration(root, "bun", linux)).toStrictEqual({
    command: "bun",
    tier: "core",
    kind: "formula",
    package: "bun",
  });
  expect(await toolDeclaration(root, "delta", mac)).toStrictEqual({
    command: "delta",
    tier: "ondemand",
    kind: "formula",
    package: "git-delta",
  });
  expect(await toolDeclaration(root, "bwrap", linux)).toStrictEqual({
    command: "bwrap",
    tier: "ondemand",
    kind: "formula",
    package: "bubblewrap",
  });
  expect(await toolDeclaration(root, "git-lfs", linux)).toStrictEqual({
    command: "git-lfs",
    tier: "ondemand",
    kind: "formula",
    package: "git-lfs",
  });
  expect(await toolDeclaration(root, "codex", wsl)).toStrictEqual({
    command: "codex",
    tier: "core",
    kind: "cask",
    package: "codex",
  });
  expect(await toolDeclaration(root, "bwrap", mac)).toBeUndefined();
  expect(await toolDeclaration(root, "maccy", mac)).toBeUndefined();
  expect(
    (await brewEntries(root, mac)).map(({ kind, name }) => [kind, name]),
  ).toStrictEqual([
    ["formula", "bun"],
    ["formula", "git-delta"],
    ["formula", "git-lfs"],
    ["cask", "maccy"],
  ]);
});

test("agx and semlint are unconditional core formulas on every host", async () => {
  const root = fixture();
  writeFileSync(
    join(root, "mise.toml"),
    '[bootstrap.packages]\n"brew:fuyutarow/tap/agx" = "latest"\n"brew:fuyutarow/tap/semlint" = "latest"\n',
  );
  for (const host of [linux, mac, wsl]) {
    expect(
      (await brewEntries(root, host))
        .map(({ name }) => name)
        .filter((name) => name.startsWith("fuyutarow/tap/")),
    ).toStrictEqual(["fuyutarow/tap/agx", "fuyutarow/tap/semlint"]);
  }
  for (const host of [linux, mac, wsl])
    expect(await toolDeclaration(root, "agx", host)).toStrictEqual({
      command: "agx",
      tier: "core",
      kind: "formula",
      package: "fuyutarow/tap/agx",
    });
  for (const host of [linux, mac, wsl])
    expect(await toolDeclaration(root, "semlint", host)).toStrictEqual({
      command: "semlint",
      tier: "core",
      kind: "formula",
      package: "fuyutarow/tap/semlint",
    });
});

test("tool:get only installs a declared missing formula", async () => {
  const root = fixture();
  const installed: string[] = [];
  const result = await getTool(root, "delta", {
    host: mac,
    isInstalled: () => false,
    install: (_kind, packageName) => {
      installed.push(packageName);
      return Promise.resolve(0);
    },
  });
  expect(result.status).toBe("installed");
  expect(installed).toStrictEqual(["git-delta"]);

  const undeclared = await getTool(root, "maccy", {
    host: mac,
    isInstalled: () => false,
    install: (_kind, packageName) => {
      installed.push(packageName);
      return Promise.resolve(0);
    },
  });
  expect(undeclared.status).toBe("undeclared");
  expect(installed).toStrictEqual(["git-delta"]);

  const gitLfs = await getTool(root, "git-lfs", {
    host: linux,
    isInstalled: () => false,
    install: (_kind, packageName) => {
      installed.push(packageName);
      return Promise.resolve(0);
    },
  });
  expect(gitLfs).toStrictEqual({
    status: "installed",
    declaration: {
      command: "git-lfs",
      tier: "ondemand",
      kind: "formula",
      package: "git-lfs",
    },
  });
  expect(installed).toStrictEqual(["git-delta", "git-lfs"]);
});

test("tool:get preserves cask ownership for a declared cask command", async () => {
  const root = fixture();
  const installs: string[] = [];
  const result = await getTool(root, "codex", {
    host: wsl,
    isInstalled: () => false,
    install: (kind, packageName) => {
      installs.push(`${kind}:${packageName}`);
      return Promise.resolve(0);
    },
  });
  expect(result).toStrictEqual({
    status: "installed",
    declaration: {
      command: "codex",
      tier: "core",
      kind: "cask",
      package: "codex",
    },
  });
  expect(installs).toStrictEqual(["cask:codex"]);
});

test("a condition that no reader knows is refused, not ignored", () => {
  expect(() =>
    parseBrewEntries(
      '[bootstrap.packages]\n"brew:jq" = { os = "windows" }\n',
      "core",
    ),
  ).toThrow("os");
});

test("a formula declared absent is not a declared one", async () => {
  const root = fixture();
  writeFileSync(
    join(root, "mise.toml"),
    '[bootstrap.packages]\n"brew:poppler" = { state = "absent" }\n"brew:bun" = { state = "present" }\n"brew:xpdf" = { os = "linux", state = "absent" }\n',
  );
  expect((await brewEntries(root, mac)).map(({ name }) => name)).toStrictEqual([
    "bun",
    "git-delta",
    "git-lfs",
    "maccy",
  ]);
  expect(await toolDeclaration(root, "poppler", mac)).toBeUndefined();
  expect(await absentFormulas(root, mac)).toStrictEqual(["poppler"]);
  expect(await absentFormulas(root, linux)).toStrictEqual(["poppler", "xpdf"]);
  const got = await getTool(root, "poppler", {
    host: mac,
    isInstalled: () => false,
    install: () => Promise.resolve(0),
  });
  expect(got.status).toBe("undeclared");
});

test("an absent cask and a package declared both ways are refused", async () => {
  expect(() =>
    parseBrewEntries(
      '[bootstrap.packages]\n"brew-cask:maccy" = { state = "absent" }\n',
      "core",
    ),
  ).toThrow("cask");
  const root = fixture();
  writeFileSync(
    join(root, "mise.toml"),
    '[bootstrap.packages]\n"brew:git-lfs" = { state = "absent" }\n',
  );
  expect(await brewEntries(root, mac).then(() => "", String)).toContain(
    "declared both present and absent",
  );
});
