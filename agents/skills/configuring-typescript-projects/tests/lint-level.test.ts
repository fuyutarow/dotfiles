// What the comparison promises: each kind of difference is named, and nothing that differs ends with 0.
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LEVEL = fileURLToPath(import.meta.resolve("#scripts/lint-level.ts"));
const scratch = await mkdtemp(join(tmpdir(), "lint-level-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const PLUGIN = `export default { meta: { name: "x" }, rules: { "no-guess": { create: () => ({}) }, "no-page": { create: () => ({}) } } };\n`;
async function repository(
  name: string,
  config: Record<string, unknown>,
  shared?: Record<string, unknown>,
): Promise<string> {
  const root = join(scratch, name);
  await Bun.write(join(root, "bunfig.toml"), "");
  await Bun.write(join(root, "plugin.js"), PLUGIN);
  await Bun.write(join(root, ".oxlintrc.json"), JSON.stringify(config));
  if (shared !== undefined)
    await Bun.write(join(root, "shared/level.json"), JSON.stringify(shared));
  await Bun.write(join(root, "src/a.ts"), "export {};\n");
  await Bun.write(join(root, "src/a.test.ts"), "export {};\n");
  return root;
}

async function compare(reference: string, target: string) {
  const child = Bun.spawn([process.execPath, LEVEL, reference, target], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { out, err, code };
}

const syntax = (...selectors: string[]) => [
  "error",
  ...selectors.map((selector) => ({ selector, message: `not ${selector}` })),
];
const house = {
  jsPlugins: [{ name: "mine", specifier: "./plugin.js" }],
  rules: {
    "eslint/no-console": "error",
    "eslint/max-depth": ["error", 2],
    "mine/no-guess": "error",
    "eslint/no-restricted-syntax": syntax("TryStatement", "SwitchStatement"),
  },
};

test("the same level under other names, words and files is no difference", async () => {
  const a = await repository("same-a", house);
  const b = await repository(
    "same-b",
    { extends: ["./shared/level.json"] },
    {
      ...house,
      jsPlugins: [{ name: "theirs", specifier: "../plugin.js" }],
      rules: {
        "eslint/no-console": "error",
        "eslint/max-depth": ["error", 2],
        "theirs/no-guess": "error",
        "eslint/no-restricted-syntax": [
          "error",
          { message: "other words", selector: "SwitchStatement" },
          { selector: "TryStatement" },
        ],
      },
    },
  );
  const { out, err, code } = await compare(
    join(a, "src/a.ts"),
    join(b, "src/a.ts"),
  );
  expect(err).toBe("");
  expect(out).toContain('"missing":[],"missingOwn":[],"missingRefusals":[]');
  expect(code).toBe(0);
});

test.each([
  [
    "a ready-made rule",
    { "eslint/no-console": "off" },
    '"missing":["no-console"]',
  ],
  ["an own rule", { "mine/no-guess": "off" }, '"missingOwn":["no-guess"]'],
  [
    "one refused form",
    { "eslint/no-restricted-syntax": syntax("TryStatement") },
    "SwitchStatement",
  ],
  [
    "an option",
    { "eslint/max-depth": ["error", 5] },
    '"otherOptions":[{"rule":"max-depth","reference":"[2]","target":"[5]"}]',
  ],
])("%s that differs is named and ends with 1", async (kind, changed, said) => {
  const a = await repository(`${kind}-a`, house);
  const b = await repository(`${kind}-b`, {
    ...house,
    rules: { ...house.rules, ...changed },
  });
  const { out, code } = await compare(join(a, "src/a.ts"), join(b, "src/a.ts"));
  expect(out).toContain(said);
  expect(code).toBe(1);
});

test("an override holds only for the files it names", async () => {
  const a = await repository("over-a", house);
  const b = await repository("over-b", {
    ...house,
    overrides: [{ files: ["*.test.ts"], rules: { "mine/no-guess": "off" } }],
  });
  expect((await compare(join(a, "src/a.ts"), join(b, "src/a.ts"))).code).toBe(
    0,
  );
  expect(
    (await compare(join(a, "src/a.test.ts"), join(b, "src/a.test.ts"))).out,
  ).toContain('"missingOwn":["no-guess"]');
});

const named = (selector: string) =>
  `export default { meta: { name: "x" }, rules: { "no-guess": { create: () => ({}) }, "no-attempt": { meta: { docs: { refuses: [${JSON.stringify(selector)}] } }, create: () => ({ [${JSON.stringify(selector)}]: () => undefined }) } } };\n`;

test("a form that a named rule refuses matches the entry of a list, and only that form", async () => {
  const a = await repository("list-a", {
    rules: { "eslint/no-restricted-syntax": syntax("TryStatement") },
  });
  const config = {
    jsPlugins: [{ name: "mine", specifier: "./plugin.js" }],
    rules: { "mine/no-attempt": "error" },
  };
  const b = await repository("list-b", config);
  await Bun.write(join(b, "plugin.js"), named("TryStatement"));
  expect((await compare(join(a, "src/a.ts"), join(b, "src/a.ts"))).code).toBe(
    0,
  );
  const c = await repository("list-c", config);
  await Bun.write(join(c, "plugin.js"), named("CatchClause"));
  const other = await compare(join(a, "src/a.ts"), join(c, "src/a.ts"));
  expect(other.code).toBe(1);
  expect(other.out).toContain("TryStatement");
  // One name over other forms is told too.
  const names = await compare(join(b, "src/a.ts"), join(c, "src/a.ts"));
  expect(names.code).toBe(1);
  expect(names.out).toContain('"otherJudgement":[{"rule":"no-attempt"');
  // Nor does the name in the shared file answer for it.
  await Bun.write(
    join(c, "shared/level.json"),
    JSON.stringify({
      ...config,
      jsPlugins: [{ name: "mine", specifier: "../plugin.js" }],
    }),
  );
  const audit = Bun.spawnSync([
    process.execPath,
    LEVEL,
    "--unaccounted",
    join(c, "shared/level.json"),
    join(b, "src/a.ts"),
    join(c, "src/a.ts"),
  ]);
  expect(audit.stdout.toString()).toContain('"no-attempt"]}');
  expect(audit.exitCode).toBe(1);
});

test("a shared file that is not there ends with 2, not with no difference", async () => {
  const a = await repository("gone-a", house);
  const b = await repository("gone-b", { extends: ["./shared/none.json"] });
  const { err, code } = await compare(join(a, "src/a.ts"), join(b, "src/a.ts"));
  expect(code).toBe(2);
  expect(err).not.toBe("");
});

const say = (kind: string, name: string) =>
  `[[declined]]\n${kind}s = ['${name}']\nreason = "tried"\n`;

test("what the shared file neither has nor declines is unaccounted, overrides included", async () => {
  const a = await repository("open-a", {
    ...house,
    overrides: [
      {
        files: ["apps/**"],
        rules: {
          "eslint/no-alert": "error",
          "promise/param-names": "error",
          "mine/no-page": "error",
        },
      },
      { files: ["*.test.ts"], rules: { "mine/no-guess": "off" } },
    ],
  });
  const shared = {
    rules: { "eslint/no-console": "off", "eslint/max-depth": ["error", 5] },
  };
  const b = await repository(
    "open-b",
    { extends: ["./shared/level.json"] },
    shared,
  );
  const file = join(b, "shared/level.json");
  const ask = async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        LEVEL,
        "--unaccounted",
        file,
        join(a, "src/a.ts"),
        join(b, "src/a.ts"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, code] = await Promise.all([child.stdout.text(), child.exited]);
    return { open: out.slice(out.indexOf('"unaccounted"')), code };
  };
  const before = await ask();
  expect(before.code).toBe(1);
  for (const name of [
    "promise/param-names",
    "no-alert",
    "no-page",
    "no-guess",
    "TryStatement",
    "SwitchStatement",
  ])
    expect(before.open).toContain(name);
  for (const name of ["no-console", "max-depth"])
    expect(before.open).not.toContain(name);
  await Bun.write(
    join(b, "shared/declined.toml"),
    [
      ...["promise/*", "no-alert", "no-page", "no-guess"].map((name) =>
        say("rule", name),
      ),
      ...["TryStatement", "SwitchStatement"].map((name) =>
        say("refusal", `no-restricted-syntax {"selector":"${name}"}`),
      ),
    ].join(""),
  );
  expect(await ask()).toStrictEqual({ open: '"unaccounted":[]}\n', code: 0 });
});
