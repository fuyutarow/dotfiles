import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredProvider, hostKind, windowsArguments } from "#root/runtime.ts";
import {
  hasManagedDefaultFacade,
  installDesktopFacade,
  launcherContents,
  retireManagedDefaultFacade,
  wslDistroName,
} from "#root/codex-runtime.ts";
import {
  conptyConfigArgument,
  conptyEnvironment,
  desktopArguments,
  shouldUseConpty,
} from "#root/codex-wsl.ts";
import { bridgeHooks, deployWindowsAssets } from "#root/windows-assets.ts";

// Windows asset deployment translates paths with WSL's wslpath and exits without it.
const wslTest = test.skipIf(Bun.which("wslpath") === null);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(base = tmpdir()): string {
  const root = mkdtempSync(join(base, "codex-runtime-"));
  roots.push(root);
  return root;
}

describe("WSL dual Codex runtime", () => {
  test("declares the standalone provider for every host", async () => {
    expect((await declaredProvider(REPO_ROOT, "wsl")).unwrap()).toBe(
      "standalone",
    );
    expect((await declaredProvider(REPO_ROOT, "linux")).unwrap()).toBe(
      "standalone",
    );
    expect((await declaredProvider(REPO_ROOT, "mac")).unwrap()).toBe(
      "standalone",
    );
  });

  test("detects the three supported host kinds", () => {
    expect(hostKind("darwin", false)).toBe("mac");
    expect(hostKind("linux", true)).toBe("wsl");
    expect(hostKind("linux", false)).toBe("linux");
  });

  test("preserves argv order and translates only declared path operands", async () => {
    const translated = await windowsArguments(
      [
        "exec",
        "--cd",
        "/work/tree",
        "--image=/tmp/photo.png",
        "--output-last-message",
        "/tmp/final.md",
        "prompt",
        "--",
        "-C",
        "/literal",
      ],
      (value) => `WIN(${value})`,
    );
    expect(translated).toStrictEqual([
      "exec",
      "--cd",
      "WIN(/work/tree)",
      "--image=WIN(/tmp/photo.png)",
      "--output-last-message",
      "WIN(/tmp/final.md)",
      "prompt",
      "--",
      "-C",
      "/literal",
    ]);
  });

  test("facade forwards literal argv through a fake Bun without shell substitutions", () => {
    const root = fixture();
    const marker = join(root, "shell-substitution-ran");
    const fakeBun = join(root, "fake-bun");
    const facade = join(root, "codex");
    const log = join(root, "argv.log");
    const literalDotfiles = `${root}/literal-$dollar-\`touch ${marker}\`-$(touch ${marker})`;
    writeFileSync(
      fakeBun,
      '#!/usr/bin/env sh\nprintf \'%s\\n\' "$@" > "$FAKE_BUN_LOG"\n',
      "utf8",
    );
    chmodSync(fakeBun, 0o755);
    writeFileSync(facade, launcherContents(fakeBun, literalDotfiles), "utf8");
    chmodSync(facade, 0o755);

    const result = Bun.spawnSync([facade, "resume"], {
      env: { ...process.env, FAKE_BUN_LOG: log },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(result.exitCode).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toStrictEqual([
      join(literalDotfiles, "agents/codex/codex-wsl.ts"),
      "resume",
    ]);
    expect(existsSync(marker)).toBe(false);
  });

  test("preserves an explicit --cd without adding a second working directory", async () => {
    expect(
      await desktopArguments(
        "codex.exe",
        "/work/default",
        [
          "exec",
          "--cd",
          "/work/selected",
          "--output-last-message",
          "/tmp/final.md",
        ],
        (value) => `WIN(${value})`,
      ),
    ).toStrictEqual([
      "codex.exe",
      "exec",
      "--cd",
      "WIN(/work/selected)",
      "--output-last-message",
      "WIN(/tmp/final.md)",
    ]);
  });

  test("uses ConPTY only for an interactive UI, not headless command forms", () => {
    expect(shouldUseConpty(true, true, [])).toBe(true);
    expect(shouldUseConpty(false, true, [])).toBe(false);
    expect(shouldUseConpty(true, false, [])).toBe(false);
    for (const args of [
      ["exec"],
      ["--version"],
      ["version"],
      ["--help"],
      ["-h"],
      ["app-server"],
    ])
      expect(shouldUseConpty(true, true, args)).toBe(false);
  });

  test("encodes the ConPTY launch contract as bounded UTF-8 JSON", () => {
    const encoded = conptyConfigArgument({
      executable: "C:\\Program Files\\Codex\\codex.exe",
      args: ["exec", "hello"],
      cwd: "\\\\wsl.localhost\\r99-u26\\home\\fuyu\\Workspace\\example-research",
      codeXHome: "C:\\Users\\fuyutarow\\.codex",
      cols: 120,
      rows: 40,
    });
    expect(encoded).toBe(
      Buffer.from(
        JSON.stringify({
          executable: "C:\\Program Files\\Codex\\codex.exe",
          args: ["exec", "hello"],
          cwd: "\\\\wsl.localhost\\r99-u26\\home\\fuyu\\Workspace\\example-research",
          codeXHome: "C:\\Users\\fuyutarow\\.codex",
          cols: 120,
          rows: 40,
        }),
        "utf8",
      ).toString("base64"),
    );
  });

  test("declares the VT ConPTY terminal through WSLENV without disturbing declared transfers", () => {
    expect(
      conptyEnvironment({
        TERM: "xterm-256color",
        WSLENV: "HOME/u:PATH/l",
      }),
    ).toStrictEqual({
      TERM: "xterm-256color",
      WSLENV: "HOME/u:PATH/l:TERM",
    });
    expect(conptyEnvironment({ TERM: "dumb", WSLENV: "TERM/u" })).toStrictEqual(
      {
        TERM: "xterm-256color",
        WSLENV: "TERM/u",
      },
    );
  });

  test("retires only the managed plain facade while keeping standalone releases", async () => {
    const home = fixture();
    const release = join(home, ".codex/packages/standalone/releases/0.1.0");
    const bin = join(home, ".local/bin");
    mkdirSync(release, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(release, "codex"), "standalone", "utf8");
    const contents = launcherContents("/opt/bun/bin/bun", "/work/dotfiles");
    writeFileSync(join(bin, "codex"), contents, "utf8");

    expect((await hasManagedDefaultFacade(home)).unwrap()).toBe(true);
    writeFileSync(join(bin, "codex.exe"), "stale desktop facade", "utf8");
    await installDesktopFacade(home, contents);
    expect(await retireManagedDefaultFacade(home)).toBe(true);
    expect(existsSync(release)).toBe(true);
    expect(existsSync(join(bin, "codex"))).toBe(false);
    expect(readFileSync(join(bin, "codex.exe"), "utf8")).toBe(contents);
  });

  test("leaves an unmanaged plain codex executable alone", async () => {
    const home = fixture();
    const bin = join(home, ".local/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex"), "#!/bin/sh\necho user\n", "utf8");

    expect((await hasManagedDefaultFacade(home)).unwrap()).toBe(false);
    expect(await retireManagedDefaultFacade(home)).toBe(false);
    expect(readFileSync(join(bin, "codex"), "utf8")).toContain("echo user");
  });

  test("derives the WSL distro from a wslpath fixture for noninteractive shells", async () => {
    expect(
      await wslDistroName("", () =>
        Promise.resolve("\\\\wsl.localhost\\r99-u26\\"),
      ),
    ).toBe("r99-u26");
  });

  test("bridges only command hooks and leaves unknown hook values intact", () => {
    const result = bridgeHooks(
      {
        hooks: [
          { type: "command", command: "bun hook.ts" },
          { type: "other", command: "keep" },
        ],
      },
      "r99-u26",
      "/home/linuxbrew/.linuxbrew/bin/bun",
      "/home/fuyu/dotfiles/agents/codex/windows-hook.ts",
    );
    expect(JSON.stringify(result)).toContain("wsl.exe");
    expect(JSON.stringify(result)).toContain("r99-u26");
    expect(result).toMatchObject({
      hooks: [{ type: "command" }, { type: "other", command: "keep" }],
    });
  });

  wslTest(
    "backs up an existing skill directory before replacing it with copied contents [needs WSL wslpath]",
    async () => {
      // Keep the path short for the Windows C# compiler invoked by asset deployment.
      const root = fixture(process.platform === "linux" ? "/tmp" : tmpdir());
      const dotfiles = join(root, "dotfiles");
      const home = join(root, "windows-home");
      const linuxHome = join(root, "linux-home");
      const sourceSkill = join(dotfiles, "agents/skills/example");
      mkdirSync(sourceSkill, { recursive: true });
      mkdirSync(join(dotfiles, "agents/commands"), { recursive: true });
      mkdirSync(join(dotfiles, "agents/codex"), { recursive: true });
      mkdirSync(join(linuxHome, ".codex"), { recursive: true });
      writeFileSync(join(sourceSkill, "SKILL.md"), "new skill", "utf8");
      writeFileSync(
        join(dotfiles, "agents/codex/AGENTS.md"),
        "guidance",
        "utf8",
      );
      writeFileSync(
        join(dotfiles, "agents/codex/windows-conpty.cs"),
        "class Program { static int Main() { return 0; } }",
        "utf8",
      );
      writeFileSync(
        join(dotfiles, "agents/commands/prompt.md"),
        "prompt",
        "utf8",
      );
      writeFileSync(join(linuxHome, ".codex/hooks.json"), "{}", "utf8");
      const existing = join(home, ".agents/skills/example");
      mkdirSync(existing, { recursive: true });
      writeFileSync(join(existing, "old.md"), "user content", "utf8");

      const deployed = await deployWindowsAssets(
        dotfiles,
        home,
        linuxHome,
        "r99-u26",
      );
      if (deployed.isErr()) return;
      expect(deployed.isOk()).toBe(true);

      const backups = join(home, ".codex/dotfiles-backups");
      const [stamp] = readdirSync(backups);
      expect(stamp).toBeDefined();
      if (stamp === undefined) return;
      expect(
        readFileSync(
          join(backups, stamp, ".agents/skills/example/old.md"),
          "utf8",
        ),
      ).toBe("user content");
      expect(readFileSync(join(existing, "SKILL.md"), "utf8")).toBe(
        "new skill",
      );
      expect(existsSync(join(existing, "old.md"))).toBe(false);
    },
  );
});

test("a plain facade that cannot be read is not reported as retired", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-facade-"));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/codex"), "x", { mode: 0o200 });
  expect((await hasManagedDefaultFacade(home)).isErr()).toBe(true);
});
