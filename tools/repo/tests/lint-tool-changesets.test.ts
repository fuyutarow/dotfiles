import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  lintToolChangesets,
  toolDiffEntries,
  toolChangesetProblems,
  type ToolDiffEntry,
} from "#root/lint-tool-changesets.ts";

const tool = "agx";
const packagePath = `tools/${tool}/package.json`;
const changelogPath = `tools/${tool}/CHANGELOG.md`;
const changePath = `tools/${tool}/.changes/fix-worker-release.md`;
const packageAt = (version: string): string =>
  JSON.stringify({ name: tool, version });
const validChange =
  "---\nbump: patch\n---\n\nFix worker release instructions\n";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0))
    await rm(path, { recursive: true, force: true });
});

const jj = async (cwd: string, args: string[]): Promise<string> => {
  const result = await runProcess(
    [
      "jj",
      "--config",
      "user.name=Fixture",
      "--config",
      "user.email=fixture@example.test",
      ...args,
    ],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 },
  );
  expect(result.stderr).not.toContain("Error:");
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
};

test("alpha releases after the fork do not count as worker edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "versionguard-fork-"));
  temporary.push(root);
  const main = join(root, "main");
  const worker = join(root, "worker");
  await mkdir(main);
  await jj(root, ["git", "init", "--colocate", main]);
  await mkdir(join(main, `tools/${tool}/.changes`), { recursive: true });
  const originalChangelog = "# Changelog\n\n- Original release\n";
  await writeFile(join(main, packagePath), packageAt("4.7.0"));
  await writeFile(join(main, changelogPath), originalChangelog);
  await jj(main, ["commit", "-m", "seed tool"]);
  await jj(main, ["bookmark", "set", "alpha", "-r", "@-"]);
  await jj(main, [
    "workspace",
    "add",
    "--name",
    "worker",
    "--revision",
    "alpha",
    worker,
  ]);

  await writeFile(join(main, packagePath), packageAt("4.8.0"));
  await writeFile(
    join(main, changelogPath),
    "# Changelog\n\n- Land-generated release\n",
  );
  await jj(main, ["commit", "-m", "land another ticket"]);
  await jj(main, ["bookmark", "set", "alpha", "-r", "@-"]);

  await mkdir(join(worker, `tools/${tool}/.changes`), { recursive: true });
  await writeFile(join(worker, changePath), validChange);
  expect(await lintToolChangesets(worker)).toStrictEqual([]);

  await writeFile(join(worker, packagePath), packageAt("4.7.1"));
  expect((await lintToolChangesets(worker))?.join("\n")).toContain(
    "package version changed",
  );
  await writeFile(join(worker, packagePath), packageAt("4.7.0"));
  await writeFile(
    join(worker, changelogPath),
    `${originalChangelog}\n- Hand edit\n`,
  );
  expect((await lintToolChangesets(worker))?.join("\n")).toContain(
    "CHANGELOG.md is written by push",
  );
}, 30_000);

function lint(
  entries: ToolDiffEntry[],
  files: Record<string, string>,
  baseFiles: Record<string, string> = {},
): string[] {
  return toolChangesetProblems(entries, {
    current: (path) => files[path],
    base: (path) => baseFiles[path],
  });
}

test("a correctly shaped slug changeset passes", () => {
  expect(
    lint([{ path: changePath, status: "A" }], { [changePath]: validChange }),
  ).toStrictEqual([]);
});

test("a manually changed tool version fails with the generator command", () => {
  const problems = lint(
    [{ path: packagePath, status: "M" }],
    { [packagePath]: packageAt("4.8.0") },
    { [packagePath]: packageAt("4.7.0") },
  );

  expect(problems.join("\n")).toContain(
    "tools/agx/package.json: package version changed in the workspace diff",
  );
  expect(problems.join("\n")).toContain("mise run changeset -- agx patch");
  expect(problems.join("\n")).toContain('"Describe the user-visible change"');
});

test("a new tool's first package.json is not a version change", () => {
  expect(
    lint([{ path: packagePath, status: "A" }], {
      [packagePath]: packageAt("0.0.0"),
    }),
  ).toStrictEqual([]);
});

test("deleting a tool needs no release", () => {
  expect(
    lint(
      [
        { path: packagePath, status: "D" },
        { path: "tools/agx/CHANGELOG.md", status: "D" },
      ],
      {},
      { [packagePath]: packageAt("4.7.0") },
    ),
  ).toStrictEqual([]);
});

test("a hand-edited changelog fails and points to a changeset", () => {
  const problems = lint([{ path: changelogPath, status: "M" }], {
    [changelogPath]: "# Changelog\n",
  });

  expect(problems.join("\n")).toContain("CHANGELOG.md is written by push");
  expect(problems.join("\n")).toContain("mise run changeset -- agx patch");
});

test("version-named and malformed changesets fail", () => {
  const versionPath = `tools/${tool}/.changes/1.4.2.md`;
  const malformedPath = `tools/${tool}/.changes/bad-shape.md`;
  const problems = lint(
    [
      { path: versionPath, status: "A" },
      { path: malformedPath, status: "A" },
    ],
    {
      [versionPath]: validChange,
      [malformedPath]: "---\nbump: patch\n---\n\n- already a bullet\n",
    },
  );

  expect(problems.join("\n")).toContain("filename must be a descriptive slug");
  expect(problems.join("\n")).toContain("entry must be plain text");
});

test("unrelated manifest edits and deleted changesets pass", () => {
  const deletedPath = `tools/${tool}/.changes/old-entry.md`;
  expect(
    lint(
      [
        { path: packagePath, status: "M" },
        { path: deletedPath, status: "D" },
      ],
      {
        [packagePath]:
          '{"name":"agx","version":"4.7.0","description":"updated"}',
      },
      { [packagePath]: packageAt("4.7.0") },
    ),
  ).toStrictEqual([]);
});

test("the alpha-to-workspace fixture diff identifies adds, edits, and deletes", () => {
  expect(
    toolDiffEntries(
      new Map([
        [packagePath, packageAt("4.7.0")],
        [`tools/${tool}/.changes/old-entry.md`, validChange],
      ]),
      new Map([
        [packagePath, packageAt("4.8.0")],
        [`tools/${tool}/.changes/new-entry.md`, validChange],
      ]),
    ),
  ).toStrictEqual([
    { status: "A", path: `tools/${tool}/.changes/new-entry.md` },
    { status: "D", path: `tools/${tool}/.changes/old-entry.md` },
    { status: "M", path: packagePath },
  ]);
});

async function runProcess(
  argv: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    stdin?: "ignore";
    stdout?: "pipe";
    stderr?: "pipe";
    timeout?: number;
  },
) {
  const child = Bun.spawn(argv, {
    ...options,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeout ?? 15_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("guard accepts the same layout variants as alpha's changeset parser", () => {
  for (const content of [
    "bump: minor\nNo delimiters or blank line\n",
    "---\nbump: major\n---\nNo blank line\n",
  ])
    expect(
      lint([{ path: changePath, status: "A" }], { [changePath]: content }),
    ).toStrictEqual([]);
});

test("invalid descriptive slugs are rejected", () => {
  const path = "tools/agx/.changes/Bad_slug.md";
  expect(
    lint([{ path, status: "A" }], { [path]: validChange }).join("\n"),
  ).toContain("lowercase letters, numbers, and hyphens");
});

test("missing alpha fails closed instead of passing", async () => {
  const root = await mkdtemp(join(tmpdir(), "versionguard-no-alpha-"));
  temporary.push(root);
  await jj(root, ["git", "init", "--colocate", "."]);
  expect(await lintToolChangesets(root)).toBeUndefined();
});

const packageProblems = (before: string, after: string) =>
  toolChangesetProblems([{ path: packagePath, status: "M" }], {
    base: () => before,
    current: () => after,
  });

test("a package without a version may change; losing or gaining one is still refused", () => {
  const plain = JSON.stringify({ name: tool });
  const changed = JSON.stringify({ name: tool, private: true });
  expect(packageProblems(plain, changed)).toStrictEqual([]);
  expect(packageProblems(packageAt("1.0.0"), plain)).not.toStrictEqual([]);
  expect(packageProblems(plain, packageAt("1.0.0"))).not.toStrictEqual([]);
  expect(packageProblems("{", "{}")).not.toStrictEqual([]);
});
