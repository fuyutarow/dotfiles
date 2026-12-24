import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(REPO_ROOT, "tools/repo/skills-doctor.ts");

function makeDotfiles(
  skillNames: string[],
  thirdPartyNames: string[] = [],
): string {
  const dir = mkdtempSync(join(tmpdir(), "skills-doctor-dotfiles-"));
  for (const name of skillNames) {
    mkdirSync(join(dir, "agents/skills", name), { recursive: true });
    writeFileSync(
      join(dir, "agents/skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: In-house fixture skill.\n---\n# ${name}\n`,
    );
  }
  const rows = thirdPartyNames
    .map(
      (skill) => `\n[[skills]]\nsource = "vendor/repo"\nskill = "${skill}"\n`,
    )
    .join("");
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(
    join(dir, "agents/skills.thirdparty.toml"),
    `cli_version = "1.5.22"\n${rows}`,
  );
  return dir;
}

function run(dotfiles: string, home: string): { out: string; code: number } {
  const bin = mkdtempSync(join(tmpdir(), "skills-doctor-empty-path-"));
  using _bin = {
    [Symbol.dispose]() {
      rmSync(bin, { recursive: true, force: true });
    },
  };
  const proc = Bun.spawnSync([process.execPath, SCRIPT], {
    env: {
      ...process.env,
      DOTFILES: dotfiles,
      HOME: home,
      PATH: bin,
    },
  });
  return {
    out: proc.stdout.toString() + proc.stderr.toString(),
    code: proc.exitCode ?? -1,
  };
}

function cleanup(...paths: string[]): void {
  for (const path of paths) rmSync(path, { recursive: true, force: true });
}

describe("skills-wiring repo lint", () => {
  test("passes with an empty HOME and no Claude executable", () => {
    const dotfiles = makeDotfiles(["alpha-skill", "beta-skill"]);
    const home = mkdtempSync(join(tmpdir(), "skills-doctor-empty-home-"));
    expect(existsSync(join(home, ".claude"))).toBe(false);
    const { out, code } = run(dotfiles, home);
    expect(code).toBe(0);
    expect(out).toContain("2 in-house skill directories are valid");
    cleanup(dotfiles, home);
  });

  test("ignores a retired skill's leftover node_modules, not a skill without SKILL.md", () => {
    const dotfiles = makeDotfiles(["alpha-skill"]);
    const home = mkdtempSync(join(tmpdir(), "skills-doctor-residue-home-"));
    const retired = join(dotfiles, "agents/skills/retired-skill");
    mkdirSync(join(retired, "node_modules/cleye"), { recursive: true });
    const residue = run(dotfiles, home);
    expect(residue.code).toBe(0);
    expect(residue.out).toContain("1 in-house skill directories are valid");
    writeFileSync(join(retired, "package.json"), "{}\n");
    const broken = run(dotfiles, home);
    expect(broken.code).toBe(1);
    expect(broken.out).toContain("retired-skill: SKILL.md is missing");
    cleanup(dotfiles, home);
  });

  test("fails when a directory name and frontmatter name differ", () => {
    const dotfiles = makeDotfiles(["alpha-skill"]);
    writeFileSync(
      join(dotfiles, "agents/skills/alpha-skill/SKILL.md"),
      "---\nname: another-skill\ndescription: mismatch\n---\n",
    );
    const home = mkdtempSync(join(tmpdir(), "skills-doctor-name-home-"));
    const { out, code } = run(dotfiles, home);
    expect(code).toBe(1);
    expect(out).toContain("frontmatter name does not match the directory");
    cleanup(dotfiles, home);
  });

  test("rejects a nested agents scaffold even when empty", () => {
    const dotfiles = makeDotfiles(["alpha-skill"]);
    const home = mkdtempSync(join(tmpdir(), "skills-doctor-layout-home-"));
    mkdirSync(join(dotfiles, "agents/skills/alpha-skill/agents"));
    const { out, code } = run(dotfiles, home);
    expect(code).toBe(1);
    expect(out).toContain("nested agents/ entries are forbidden");
    cleanup(dotfiles, home);
  });

  test("fails while a retired plugin manifest remains", () => {
    const dotfiles = makeDotfiles(["alpha-skill"]);
    mkdirSync(join(dotfiles, ".claude-plugin"), { recursive: true });
    writeFileSync(join(dotfiles, ".claude-plugin/marketplace.json"), "{}\n");
    const home = mkdtempSync(join(tmpdir(), "skills-doctor-plugin-home-"));
    const { out, code } = run(dotfiles, home);
    expect(code).toBe(1);
    expect(out).toContain("retired Claude plugin manifest remains");
    cleanup(dotfiles, home);
  });

  test("fails when a third-party skill is authored in the in-house tree", () => {
    const dotfiles = makeDotfiles(["vendor-skill"], ["vendor-skill"]);
    const home = mkdtempSync(join(tmpdir(), "skills-doctor-vendor-home-"));
    const { out, code } = run(dotfiles, home);
    expect(code).toBe(1);
    expect(out).toContain("THIRD-PARTY:");
    expect(out).toContain('"vendor-skill"');
    cleanup(dotfiles, home);
  });
});

test("the machine check does not pass over an installed-plugins record it cannot read", () => {
  const dotfiles = makeDotfiles([]);
  const home = mkdtempSync(join(tmpdir(), "skills-doctor-unreadable-home-"));
  const record = join(home, ".claude/plugins/installed_plugins.json");
  mkdirSync(record, { recursive: true });
  const proc = Bun.spawnSync([process.execPath, SCRIPT], {
    env: {
      ...process.env,
      DOTFILES: dotfiles,
      HOME: home,
      SKILLS_DOCTOR_MACHINE: "1",
    },
  });
  expect(proc.exitCode).toBe(1);
  expect(proc.stdout.toString()).toContain(record);
  cleanup(dotfiles, home);
});
