import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each([".", "tools"])(
  "preset jj commit lints exactly selected TS files in %s and refuses violations",
  async (directory) => {
    const scratch = await mkdtemp(join(tmpdir(), "preset-lint-candidate-"));
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        rm(scratch, { recursive: true, force: true }),
    };
    {
      const repo = join(scratch, "repo");
      const bin = join(scratch, "bin");
      const toolchain = join(repo, directory);
      const selectedPath = "selected.ts";
      await mkdir(repo);
      await mkdir(bin);
      await mkdir(toolchain, { recursive: true });
      await symlink(
        join(
          REPO_ROOT,
          "agents/skills/wiring-mise-tasks/scripts/lint-ts-candidate.ts",
        ),
        join(bin, "lint-ts-candidate"),
      );
      await writeFile(join(bin, "git"), "#!/bin/sh\nexit 99\n", {
        mode: 0o755,
      });
      const config = join(scratch, "jj.toml");
      await writeFile(
        config,
        '[user]\nname="Fixture"\nemail="fixture@example.invalid"\n[signing]\nbehavior="drop"\n',
      );
      const env = {
        ...process.env,
        HOME: scratch,
        XDG_CONFIG_HOME: join(scratch, "config"),
        MISE_CEILING_PATHS: scratch,
        MISE_STATE_DIR: join(scratch, "mise-state"),
        JJ_CONFIG: config,
        PATH: `${bin}:${process.env["PATH"]}`,
        MISE_TRUSTED_CONFIG_PATHS: repo,
        MISE_GLOBAL_CONFIG_FILE: join(scratch, "no-global.toml"),
        PRECOMMIT_VCS: undefined,
        PRECOMMIT_REV: undefined,
        PRECOMMIT_BASE: undefined,
        PRECOMMIT_PATHS_FILE: undefined,
      };
      const run = async (args: string[]) => {
        const child = Bun.spawn(args, {
          cwd: repo,
          env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 120_000,
        });
        const [out, err, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { out, err, exit };
      };
      const readme = await readFile(
        join(REPO_ROOT, "standard-presets/typescript/README.md"),
        "utf8",
      );
      const template = readme.match(/```toml\n([\s\S]*?)\n```/u)?.[1] ?? "";
      expect(template.length).toBeGreaterThan(0);
      expect(template).toContain('run = "lint-ts-candidate --dir tools"');
      const fixtureTemplate = template.replace(
        'depends = ["fmt:staged", "lint"]',
        'depends = ["lint:ts"]',
      );
      const tasks =
        directory === "."
          ? fixtureTemplate.replace(
              'run = "lint-ts-candidate --dir tools"',
              'run = "lint-ts-candidate --dir ."',
            )
          : fixtureTemplate;
      expect(template).not.toMatch(/git diff|\$\(|\bif\s/u);
      const bunPin = (
        await readFile(join(REPO_ROOT, "mise.toml"), "utf8")
      ).match(/^bun = ("[^"]+")$/mu)?.[1];
      expect(bunPin).toBeDefined();
      await writeFile(
        join(repo, "mise.toml"),
        `[tools]\nbun = ${bunPin}\n${tasks}\n[tasks.commit]\nrun = ${JSON.stringify(`bun ${REPO_ROOT}/agents/skills/wiring-mise-tasks/scripts/jj-commit.ts`)}\n`,
      );
      await writeFile(
        join(repo, "mise.toml"),
        (await readFile(join(repo, "mise.toml"), "utf8")) +
          ["f", "fmt", "fmt:check", "fmt:staged", "test", "up", "pull", "push"]
            .map((name) => `\n[tasks."${name}"]\nrun = "true"\n`)
            .join(""),
      );
      await cp(
        join(REPO_ROOT, "standard-presets/typescript/lint-oxlint.ts"),
        join(toolchain, "lint-oxlint.ts"),
      );
      await cp(
        join(REPO_ROOT, "standard-presets/typescript/zod.ts"),
        join(toolchain, "zod.ts"),
      );
      await cp(
        join(REPO_ROOT, "standard-presets/typescript/package.json"),
        join(repo, "package.json"),
      );
      const modules = join(repo, "node_modules");
      await mkdir(join(modules, ".bin"), { recursive: true });
      for (const name of await readdir(join(REPO_ROOT, "node_modules"))) {
        if (name === ".bin") continue;
        await symlink(
          join(REPO_ROOT, "node_modules", name),
          join(modules, name),
        );
      }
      for (const name of await readdir(join(REPO_ROOT, "node_modules/.bin")))
        await symlink(
          join(REPO_ROOT, "node_modules/.bin", name),
          join(modules, ".bin", name),
        );
      await writeFile(
        join(repo, ".oxlintrc.json"),
        JSON.stringify({ rules: { "no-debugger": "error" } }),
      );
      await writeFile(
        join(repo, "tsconfig.json"),
        '{"compilerOptions":{"strict":true},"include":["*.ts"]}',
      );
      await writeFile(join(repo, ".gitignore"), "node_modules\n");
      await writeFile(join(repo, "selected.ts"), "export const value = 1;\n");
      await writeFile(join(repo, "other.ts"), "export const other = 1;\n");
      expect((await run(["jj", "git", "init", "--no-colocate"])).exit).toBe(0);
      expect((await run(["jj", "commit", "-m", "base"])).exit).toBe(0);
      const contract = await run([
        process.execPath,
        join(
          REPO_ROOT,
          "agents/skills/wiring-mise-tasks/scripts/mise-contract.ts",
        ),
        repo,
      ]);
      expect(contract.exit, contract.out + contract.err).toBe(0);
      await writeFile(join(repo, "selected.ts"), "export const value = 2;\n");
      await writeFile(join(repo, "other.ts"), "debugger;\n");
      const commit = [
        "mise",
        "run",
        "commit",
        "--",
        "-m",
        "selected",
        "--",
        selectedPath,
      ];
      const good = await run(commit);
      expect(good.exit, good.out + good.err).toBe(0);
      expect(good.out).toContain("checked 1 file(s)");
      await writeFile(join(repo, ".oxlintrc.json"), "{}");
      await writeFile(join(repo, "selected.ts"), "debugger;\n");
      const bad = await run(commit);
      expect(bad.exit, bad.out + bad.err).toBe(1);
      expect(bad.out + bad.err).toContain("no-debugger");
      await writeFile(join(repo, "note.txt"), "non-TypeScript candidate\n");
      const skipped = await run([...commit.slice(0, -1), "note.txt"]);
      expect(skipped.exit, skipped.out + skipped.err).toBe(0);
      expect(skipped.out).toContain("no candidate .ts/.tsx files");
      await rm(join(repo, "selected.ts"));
      const deleted = await run(commit);
      expect(deleted.exit, deleted.out + deleted.err).toBe(0);
      expect(deleted.out).toContain("no candidate .ts/.tsx files");
    }
  },
  120_000,
);

test("candidate bin exposes help and rejects unknown flags and positionals", async () => {
  const script = join(
    REPO_ROOT,
    "agents/skills/wiring-mise-tasks/scripts/lint-ts-candidate.ts",
  );
  for (const [args, expected] of [
    [["--help"], 0],
    [["--unknown"], 1],
    [["unexpected.ts"], 2],
    [["--dir", "../tools"], 2],
    [["--dir", "/tmp"], 2],
    [["--dir", ""], 2],
    [["--dir", ".jj"], 2],
    [["--dir", ".git/tools"], 2],
  ] satisfies [string[], number][]) {
    const child = Bun.spawn([process.execPath, script, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, out + err).toBe(expected);
  }
});
