import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSkillRefs, type Finding } from "#root/skill-refs.ts";

const CLI = join(import.meta.dir, "..", "lint-skill-refs.ts");
const made: string[] = [];

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-refs-"));
  made.push(dir);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});

const ARCHIVE = {
  "archives/skills/README.md":
    "| Skill | Archived | Why | Successor |\n|---|---|---|---|\n| [`old-skill`](old-skill/SKILL.md) | 2026-10-30 | merged | `base:coord_2612.2` |\n",
  "archives/skills/old-skill/SKILL.md": "# old\n",
};
const dotfiles = (body: string): string =>
  tree({ ...ARCHIVE, "agents/skills/writing-x/SKILL.md": body });
const standard = (files: Record<string, string>): string =>
  tree({
    "prompts/base/coord.md": "base:coord_2612.2\n",
    "prompts/base/essence.md": "base:essence_2612.5\n",
    "prompts/base/usecase-grounding.md": "base:usecase-grounding_2612.3\n",
    "prompts/fd/api-contract.md": "firedancer:api-contract_2611.5\n",
    ...files,
  });
const findingsOf = (roots: string[]): Finding[] =>
  checkSkillRefs(roots).unwrap().findings;
const reasons = (roots: string[]): string[] =>
  findingsOf(roots).map((f) => `${f.line} ${f.ref} ${f.reason}`);

describe("G1 skill names", () => {
  test("live names resolve in either spelling and across roots", () => {
    const d = dotfiles(
      "uses base-coord, base:usecase-grounding_2612.3, firedancer:api-contract and fd-api-contract\n",
    );
    expect(reasons([d, standard({})])).toEqual([]);
  });

  test("a name missing from the roots is reported with its line", () => {
    const d = dotfiles("ok\nsee base-usecase-first here\n");
    const found = findingsOf([d, standard({})]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ line: 2, ref: "base-usecase-first" });
    expect(found[0]?.reason).toContain("実在しない");
  });

  test("a retired name is allowed in a body: the index maps it to its archived contract", () => {
    const d = dotfiles("moved to old-skill\n");
    expect(reasons([d, standard({})])).toEqual([]);
  });

  test("a retired name is refused in the frontmatter description, which every turn reads", () => {
    const d = tree({
      ...ARCHIVE,
      "agents/skills/writing-x/SKILL.md":
        "---\nname: writing-x\ndescription: >-\n  Writes things. Routes to old-skill\n    and to the live owner.\n\n  After a blank line, old-skill.\n---\n\nbody old-skill\n",
    });
    const found = findingsOf([d, standard({})]);
    expect(found.map((f) => f.line)).toEqual([4, 7]);
    expect(found[0]).toMatchObject({ line: 4, ref: "old-skill" });
    expect(found[0]?.reason).toContain("description");
  });

  test("a retired name in a prompt's description paragraph is refused; in its other paragraphs it is allowed", () => {
    const d = dotfiles("x\n");
    const bad = standard({
      "prompts/base/retired-use.md":
        "base:retired-use_2612.1\n\n## 持つもの\n\nUses old-skill for routing.\n\nDetails old-skill here.\n",
    });
    const found = findingsOf([d, bad]);
    expect(found.map((f) => f.line)).toEqual([5]);
  });

  test("a skill never reports its own name", () => {
    const s = standard({
      "prompts/base/own.md": "base:own_2612.1\nbase-own\n",
    });
    expect(reasons([s, dotfiles("x\n")])).toEqual([]);
  });

  test("standard-skills alone runs the same rule", () => {
    const s = tree({
      ...ARCHIVE,
      "prompts/base/coord.md":
        "base:coord_2612.2\nsee base-gone and old-skill\n",
    });
    expect(reasons([s])).toHaveLength(2);
  });

  test("a bare word that is a retired name without a hyphen is not a reference", () => {
    const d = tree({
      "archives/skills/README.md":
        "| [`wrangler`](wrangler/SKILL.md) | d | w | none |\n",
      "archives/skills/wrangler/SKILL.md": "x\n",
      "agents/skills/writing-x/SKILL.md": "deploy with wrangler\n",
    });
    expect(reasons([d])).toEqual([]);
  });
});

describe("G1 rule ids and derivations", () => {
  const rule =
    "- UGP-1 境界：失敗しうる操作は Result を返す。\n- UGP-2 合成：段が続くなら合成する。\n";

  test("an undefined id and an undefined range member are reported; defined ones pass", () => {
    const s = standard({ "prompts/base/rules.md": rule });
    const d = dotfiles("cites UGP-1, UGP-1〜2 and UGP-3 and UTF-8\n");
    expect(reasons([d, s])).toHaveLength(1);
    expect(reasons([d, s])[0]).toContain("1 UGP-3 定義の無い系の id");
    const range = dotfiles("cites UGP-1〜3\n");
    expect(reasons([range, s])).toHaveLength(1);
    expect(reasons([range, s])[0]).toContain("UGP-3");
  });

  test("ids with a prefix that no rule defines are not rule ids", () => {
    const s = standard({ "prompts/base/rules.md": rule });
    expect(reasons([dotfiles("RFC-2119 and SHA-256\n"), s])).toEqual([]);
  });

  test("a derivation source must be a stated principle whose document exists", () => {
    const s = standard({
      "prompts/base/theorem.md":
        "base:theorem_1\n導出：P2 を X に当てる。\n導出：P1・P3 を Y に当てる。\n導出：x = 1\n",
    });
    const found = reasons([s, dotfiles("x\n")]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("P3");
    const only = tree({
      ...ARCHIVE,
      "prompts/base/theorem.md": "base:theorem_1\n導出：P2 を X に当てる。\n",
    });
    expect(reasons([only])[0]).toContain("base-usecase-grounding");
  });
});

describe("G2 duplicate definitions", () => {
  const sentence = "- UGP-1 境界：失敗しうる操作は Result を返す。\n";

  test("one definition passes and citations are not definitions", () => {
    const s = standard({ "prompts/base/rules.md": sentence });
    const d = dotfiles("- UGP-1 を引く。\nUGP-1 に従う\n");
    expect(reasons([d, s])).toEqual([]);
  });

  test("a copied sentence fails at every place, across roots", () => {
    const s = standard({ "prompts/base/rules.md": sentence });
    const d = dotfiles(sentence);
    const found = findingsOf([d, s]);
    expect(found).toHaveLength(2);
    expect(found.every((f) => f.reason.includes("2 か所"))).toBe(true);
  });
});

describe("command", () => {
  const run = (args: string[]) =>
    Bun.spawnSync([process.execPath, CLI, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

  test("exits 2 without roots, for a missing root and for a root without skills", () => {
    expect(run([]).exitCode).toBe(2);
    expect(run(["--root", ""]).exitCode).toBe(2);
    expect(run(["--rot", "x"]).exitCode).not.toBe(0);
    expect(run(["--__proto__", "x"]).exitCode).toBe(2);
    expect(run(["x"]).exitCode).toBe(2);
    expect(
      run(["--root", join(tmpdir(), "no-such-skill-root-x")]).exitCode,
    ).toBe(2);
    expect(run(["--root", tree({ "README.md": "x\n" })]).exitCode).toBe(2);
  });

  test("exits 2 when no root carries a retirement index", () => {
    const result = run(["--root", standard({})]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("retirement index");
  });

  test("exits 1 with path:line ref → reason, and 0 when clean", () => {
    const d = dotfiles("see base-gone\n");
    const bad = run(["--root", d, "--root", standard({})]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toMatch(
      /FAIL .*writing-x\/SKILL\.md:1 base-gone → 実在しない skill 名/u,
    );
    const ok = run(["--root", dotfiles("fine\n"), "--root", standard({})]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain("PASS");
  });
});

describe("layout", () => {
  test("a regular file beside the skill directories is not a skill", () => {
    const d = tree({
      ...ARCHIVE,
      "agents/skills/README.md": "# index\n",
      "agents/skills/writing-x/SKILL.md": "fine\n",
    });
    expect(checkSkillRefs([d]).unwrap().documents).toBe(1);
  });
});

describe("scope by file kind", () => {
  const scoped = (): string =>
    tree({
      ...ARCHIVE,
      "agents/skills/writing-x/SKILL.md": "see base-gone-a\n",
      "agents/skills/writing-x/references/deep/more.md": "see base-gone-b\n",
      "agents/skills/writing-x/references/notes.txt": "see base-gone-c\n",
      "agents/skills/writing-x/tests/triggers.md": "expect base-gone-d\n",
      "agents/skills/writing-x/tests/forge-verification-ledger.md":
        "ran with base-gone-e\n",
      "agents/skills/writing-x/tests/other.md": "base-gone-f\n",
      "agents/skills/writing-x/scripts/readme.md": "base-gone-g\n",
    });

  test("SKILL.md, references/**/*.md and tests/triggers.md are checked; ledgers and the rest are not", () => {
    const report = checkSkillRefs([scoped()]).unwrap();
    expect(report.findings.map((f) => f.ref).toSorted()).toEqual([
      "base-gone-a",
      "base-gone-b",
      "base-gone-d",
    ]);
    expect(report.documentsByKind).toEqual({
      "SKILL.md": 1,
      references: 1,
      "triggers.md": 1,
      prompt: 0,
    });
    expect(report.findingsByKind).toEqual({
      "SKILL.md": 1,
      references: 1,
      "triggers.md": 1,
      prompt: 0,
    });
  });

  test("a reference file naming its own skill is not a finding", () => {
    const own = tree({
      ...ARCHIVE,
      "agents/skills/writing-x/SKILL.md": "x\n",
      "agents/skills/writing-x/references/a.md": "this is writing-x\n",
    });
    expect(reasons([own])).toEqual([]);
  });
});

describe("prose compounds", () => {
  test("a listed English compound is skipped unless a skill of that name exists", () => {
    const d = dotfiles("a base-image and a base-visible ID, but base-gone\n");
    expect(reasons([d, standard({})])).toHaveLength(1);
    const real = tree({
      ...ARCHIVE,
      "agents/skills/writing-x/SKILL.md": "uses base-image\n",
      "prompts/base/image.md": "base:image_1\n",
    });
    expect(reasons([real])).toEqual([]);
    const retired = tree({
      "archives/skills/README.md":
        "| [`base-image`](base-image/SKILL.md) | d | w | none |\n",
      "archives/skills/base-image/SKILL.md": "x\n",
      "agents/skills/writing-x/SKILL.md": "uses base-image\n",
    });
    expect(reasons([retired])).toEqual([]);
  });
});

const defined = (roots: string[]): string[] =>
  Object.keys(checkSkillRefs(roots).unwrap().definitionIds).toSorted();

describe("definitions inside a paragraph", () => {
  const paragraph =
    "系（id で引く）。UGP-1 境界：失敗しうる操作は Result を返す。UGP-2 合成：段が続くなら合成する。UGP-3 削る：届かないものを消す。";
  const coord = "手順を分ける。COORD-1 順序：問題意識から始める。";
  test("each `ID ラベル：` in a sentence counts as one definition", () => {
    const s = standard({
      "prompts/base/ugp.md": paragraph,
      "prompts/base/coordination.md": coord,
    });
    expect(defined([s, dotfiles("x\n")])).toEqual([
      "COORD-1",
      "UGP-1",
      "UGP-2",
      "UGP-3",
    ]);
  });

  test("citations are not definitions and are checked against the definitions", () => {
    const s = standard({
      "prompts/base/ugp.md": paragraph,
      "prompts/base/coordination.md": coord,
    });
    const d = dotfiles(
      "UGP-1 に従う。（UGP-2）と UGP-1・UGP-3、系 COORD-1 は順序。UGP-9 に従う。\n",
    );
    const found = reasons([d, s]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("UGP-9");
    expect(defined([d, s])).toHaveLength(4);
  });

  test("G2 fails on a second definition of the same id, in another file or in the same line", () => {
    const s = standard({
      "prompts/base/ugp.md": paragraph,
      "prompts/base/other.md": "写し。UGP-1 境界：同じ文を写した。",
    });
    const found = checkSkillRefs([s, dotfiles("x\n")]).unwrap().findings;
    expect(found).toHaveLength(2);
    expect(found.every((f) => f.ref === "UGP-1")).toBe(true);
    expect(found[0]?.reason).toContain("2 か所");
    const twice = standard({
      "prompts/base/ugp.md": "UGP-1 境界：一つ目。UGP-1 境界：二つ目。",
    });
    expect(reasons([twice, dotfiles("x\n")])).toHaveLength(2);
  });

  test("a label longer than 8 characters or an ASCII colon is not a definition", () => {
    const s = standard({
      "prompts/base/x.md":
        "UGP-1 とても長いラベルの名前です：本文。UGP-2 label: text\n",
    });
    expect(defined([s, dotfiles("x\n")])).toEqual([]);
  });
});
