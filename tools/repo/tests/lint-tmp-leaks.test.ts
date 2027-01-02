import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  leakedBy,
  lintStatic,
  newEntries,
  probeProblems,
  staticFindings,
  SYSTEM_TMP,
} from "#root/lint-tmp-leaks.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "lint-tmp-leaks-"));
}

test("newEntries lists only names absent before", () => {
  expect(newEntries(["a", "b"], ["a", "b", "c", "d"])).toStrictEqual([
    "c",
    "d",
  ]);
  expect(newEntries(["a"], [])).toStrictEqual([]);
});

test("staticFindings flags literal temp bases that bypass the per-process TMPDIR", () => {
  // Assembled so this file's own source holds no literal temp-path write.
  const name = "tmp";
  const shm = "shm";
  const tmp = `/${name}`;
  const bad = [
    `mkdtempSync("${tmp}/coordinator-repo-")`,
    `mkdtempSync(join("/var${tmp}", "x-"))`,
    "await mkdtemp(`" + tmp + "/${name}-`)",
    `writeFileSync("/dev/${shm}/probe", "x")`,
    `mkdirSync('${tmp}/fixture', { recursive: true })`,
  ];
  for (const line of bad)
    expect(staticFindings("t.test.ts", line)).toHaveLength(1);
  expect(staticFindings("t.test.ts", bad.join("\n"))).toHaveLength(bad.length);
});

test("staticFindings leaves tmpdir() bases and /tmp fixture data alone", () => {
  const good = [
    `mkdtempSync(join(tmpdir(), "x-"))`,
    `const socket = "/tmp/elsewhere.sock";`,
    `expect(stderr).toContain("/tmp/claude-<uid>/ and $TMPDIR")`,
    `env: { GRAVEYARD: "/tmp/doctor-must-ignore-this-inherited-value" }`,
  ];
  for (const line of good)
    expect(staticFindings("t.test.ts", line)).toStrictEqual([]);
});

test("staticFindings honors a tmp-ok reason in the comment block directly above", () => {
  // Assembled so this file's own source holds no literal temp-path write.
  const name = "tmp";
  const write = `await mkdtemp("/${name}/so-")`;
  const justified = [
    "// tmp-ok: socket path limit",
    "// second line",
    write,
  ].join("\n");
  expect(staticFindings("t.test.ts", justified)).toStrictEqual([]);
  expect(
    staticFindings("t.test.ts", ["// tmp-ok:", write].join("\n")),
  ).toHaveLength(1);
  expect(
    staticFindings(
      "t.test.ts",
      ["// tmp-ok: far away", "const x = 1;", write].join("\n"),
    ),
  ).toHaveLength(1);
});

test("lintStatic reports file:line for a test under tests/", async () => {
  const root = scratch();
  const name = "tmp";
  mkdirSync(join(root, "tools/repo/tests"), { recursive: true });
  writeFileSync(
    join(root, "tools/repo/tests/bad.test.ts"),
    `import { mkdtempSync } from "node:fs";\nmkdtempSync("/${name}/bad-");\n`,
  );
  writeFileSync(
    join(root, "tools/repo/tests/good.test.ts"),
    `mkdtempSync(join(tmpdir(), "good-"));\n`,
  );
  const found = await lintStatic(root);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("tools/repo/tests/bad.test.ts:2:");
});

test("the repository's own tests pass the static check", async () => {
  expect(await lintStatic(REPO_ROOT)).toStrictEqual([]);
});

test("leakedBy names an entry the run leaves and ignores one it removes", async () => {
  const root = scratch();
  const leaked = await leakedBy(root, () =>
    Promise.try(() => {
      mkdirSync(join(root, "kept"));
      mkdirSync(join(root, "transient"));
      Bun.spawnSync(["rmdir", join(root, "transient")]);
    }),
  );
  expect(leaked).toStrictEqual(["kept"]);
});

test("leakedBy ignores an entry that disappears within the settle window", async () => {
  const root = scratch();
  const dir = join(root, "late");
  const leaked = await leakedBy(root, () =>
    Promise.try(() => {
      mkdirSync(dir);
      Bun.spawn(["sh", "-c", `sleep 0.3; rmdir '${dir}'`]);
    }),
  );
  expect(leaked).toStrictEqual([]);
});

test("probeProblems names a descendant's leak and removes its private parent", async () => {
  const ambientTmp = scratch();
  const leaker = `require("node:fs").mkdirSync(require("node:path").join(require("node:os").tmpdir(), "leaky-fixture"))`;
  const problems = await probeProblems(REPO_ROOT, {
    command: [
      "bun",
      "-e",
      `process.exitCode = Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(leaker)}]).exitCode`,
    ],
    ambientTmp,
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("leaky-fixture");
  expect(problems[0]).toContain("new top-level entry left by the probe");
  expect(readdirSync(ambientTmp)).toStrictEqual([]);
});

test("probeProblems fails when the probe exits nonzero", async () => {
  const ambientTmp = scratch();
  const problems = await probeProblems(REPO_ROOT, {
    command: ["bun", "-e", "process.exit(7)"],
    ambientTmp,
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("exited 7");
  expect(readdirSync(ambientTmp)).toStrictEqual([]);
});

test("probeProblems passes for the real preload probe", async () => {
  expect(
    await probeProblems(REPO_ROOT, { ambientTmp: scratch() }),
  ).toStrictEqual([]);
});

test("an unrelated process writing shared /tmp cannot change clean or leaky verdicts", async () => {
  const control = scratch();
  const noise = join(SYSTEM_TMP, `lint-tmp-unrelated-${crypto.randomUUID()}`);
  using cleanup = new DisposableStack();
  for (const leak of [false, true]) {
    const ready = join(control, `ready-${leak}`);
    const noiseEntry = `${noise}-${leak}`;
    cleanup.defer(() => {
      rmSync(noiseEntry, { recursive: true, force: true });
    });
    const bystander = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      const fs = require("node:fs");
      while (!fs.existsSync(${JSON.stringify(ready)})) await Bun.sleep(10);
      fs.mkdirSync(${JSON.stringify(noiseEntry)});
    `,
      ],
      { timeout: 10_000, stdout: "pipe", stderr: "pipe" },
    );
    const problems = await probeProblems(REPO_ROOT, {
      ambientTmp: control,
      command: [
        process.execPath,
        "-e",
        `
        const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(ready)}, "ready");
        while (!fs.existsSync(${JSON.stringify(noiseEntry)})) await Bun.sleep(10);
        if (${leak}) fs.mkdirSync(require("node:path").join(require("node:os").tmpdir(), "real-leak"));
      `,
      ],
    });
    const [exit, stdout, stderr] = await Promise.all([
      bystander.exited,
      new Response(bystander.stdout).text(),
      new Response(bystander.stderr).text(),
    ]);
    expect({ exit, stdout, stderr }).toStrictEqual({
      exit: 0,
      stdout: "",
      stderr: "",
    });
    expect(problems).toHaveLength(leak ? 1 : 0);
    expect(problems.some((p) => p.includes("real-leak"))).toBe(leak);
    expect(problems.join("\n")).not.toContain(noiseEntry);
  }
});

test("four concurrent lint:bun invocations all pass", async () => {
  const miseState = scratch();
  const results = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const child = Bun.spawn(["mise", "run", "lint:bun"], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          MISE_STATE_DIR: miseState,
          MISE_TRUSTED_CONFIG_PATHS: REPO_ROOT,
        },
        timeout: 120_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exit, stdout, stderr };
    }),
  );
  for (const result of results) {
    expect(result.stderr).not.toContain(
      "new top-level entry left by the probe",
    );
    expect(result.exit, result.stdout + result.stderr).toBe(0);
  }
}, 120_000);

// Assembled so this file's own source gives no mode that the check reads.
const MODE = ["mo", "de"].join("");
const CHMOD = ["ch", "mod"].join("");
const exec = (bits: string): string => `0o${bits}`;

test.each([
  `await writeFile(p, t, { ${MODE}: ${exec("755")} });`,
  `await writeFile(\n  p,\n  \`#!/bin/sh\\n)\`,\n  { ${MODE}: ${exec("755")} },\n);`,
  `await Bun.write(p, t);\nawait ${CHMOD}(p, ${exec("755")});`,
  `writeFileSync(p, t);\n${CHMOD}Sync(p, ${exec("700")});`,
  `writeFileSync(p, t, { ${MODE}: ${exec("700")} });`,
  `mkdirSync(dir);\nwriteFileSync(join(dir, "a"), t);\n${CHMOD}Sync(join(dir, "a"), ${exec("700")});`,
])(
  "staticFindings names the line that gives a written file an executable mode: %s",
  (text) => {
    const found = staticFindings("t.test.ts", text);
    expect(found).toHaveLength(1);
    const line = text.split("\n").findIndex((l) => l.includes("0o7"));
    expect(found[0]).toStartWith(`t.test.ts:${line + 1}: `);
    expect(found[0]).toContain("standIn()");
  },
);

test("staticFindings accepts executable-ok only with a reason, above the line or above the call", () => {
  const write = `${CHMOD}Sync(p, ${exec("755")});`;
  const call = `writeFileSync(p, t, {\n  ${MODE}: ${exec("755")},\n});`;
  for (const text of [write, call]) {
    expect(
      staticFindings("t.test.ts", `// executable-ok: the subject\n${text}`),
    ).toStrictEqual([]);
    expect(
      staticFindings("t.test.ts", `// executable-ok:\n${text}`),
    ).toHaveLength(1);
  }
});

test.each([
  `mkdirSync(dir, { ${MODE}: ${exec("700")} });`,
  `await mkdir(closed);\nawait ${CHMOD}(closed, 0);\nawait ${CHMOD}(closed, ${exec("700")});`,
  `mkdirSync(join(root, ".claude"), { recursive: true });\n${CHMOD}Sync(join(root, ".claude"), ${exec("700")});`,
  `const dir = await mkdtemp(join(tmpdir(), "x-"));\nawait ${CHMOD}(dir, ${exec("755")});`,
  `${CHMOD}Sync(p, ${exec("644")});\nwriteFileSync(p, t, { ${MODE}: ${exec("600")} });`,
])("staticFindings leaves folders and plain files alone: %s", (text) => {
  expect(staticFindings("t.test.ts", text)).toStrictEqual([]);
});

test("lintStatic reads config/ and tests folders, not archives/", async () => {
  const root = scratch();
  const text = `${CHMOD}Sync(p, ${exec("755")});\n`;
  for (const dir of ["config/x", "agents/x/tests", "archives/x"]) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "a.test.ts"), text);
  }
  expect(
    (await lintStatic(root)).map((finding) => finding.split(":")[0]),
  ).toStrictEqual(["agents/x/tests/a.test.ts", "config/x/a.test.ts"]);
});
