// Pure parts of the definition route and its hook. The end-to-end yardstick is
// bench-definitions.ts against a real catalog (README "Measurements"); these pin the rules that
// decide what a card says and what counts as internal.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  firstLine,
  isPrivate,
  isTest,
  cccPython,
  loadRetrievalConfig,
  strengthOf,
} from "#src/definitions.ts";

const loadFromText = (text: string) => {
  const path = join(
    mkdtempSync(join(tmpdir(), "retrieval-")),
    "retrieval.toml",
  );
  writeFileSync(path, text);
  return () => loadRetrievalConfig(path);
};

describe("definition cards", () => {
  test("the doc line skips a signature copy and rulers", () => {
    const doc =
      "    saturating_add(a::T, b::T) where {T<:Signed} -> T\n\n-----\nAdd two signed integers, clamping.";
    expect(firstLine("saturating_add", doc)).toBe(
      "Add two signed integers, clamping.",
    );
  });
  test("internal by convention: leading underscore or a kernel/impl/inner/helper suffix", () => {
    for (const name of [
      "_rows",
      "residual_add_flag_kernel!",
      "parse_impl",
      "walk_inner",
      "fmt_helper",
    ])
      expect(isPrivate({ name })).toBe(true);
    for (const name of ["residual_add_flag!", "kernelize", "impl_trait_for"])
      expect(isPrivate({ name })).toBe(false);
  });
  test("test files are recognised by path, not by name", () => {
    expect(isTest({ file: "packages/X/test/round.jl" })).toBe(true);
    expect(isTest({ file: "src/a.test.ts" })).toBe(true);
    expect(isTest({ file: "src/testing_utils.jl" })).toBe(false);
  });
  test("without a judge nothing is judged; with one, its thresholds decide", async () => {
    const strengths = (await loadRetrievalConfig()).match({
      ok: (config) => [
        strengthOf(9, false, config.thresholds.local),
        strengthOf(4.2, true, config.thresholds.local),
        strengthOf(2, true, config.thresholds.local),
        strengthOf(-3, true, config.thresholds.local),
        strengthOf(2.3, true, config.thresholds.jev), // p ~ 0.91
        strengthOf(-0.1, true, config.thresholds.jev), // p < 0.5
      ],
      err: (error) => [`ERROR: ${error.message}`],
    });
    expect(strengths).toStrictEqual([
      "unranked",
      "strong",
      "likely",
      "none",
      "strong",
      "none",
    ]);
  });
});

test("definitions resolve Python through the installed Bun entry's uv backend", async () => {
  const home = mkdtempSync(join(tmpdir(), "definitions-ccc-"));
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const bin = join(home, ".local/bin");
  const uvBin = join(home, ".local/share/uv/bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(uvBin, { recursive: true });
  const python = join(uvBin, "python3.12");
  writeFileSync(python, "#!/usr/bin/env bun\nprocess.exit(0);\n");
  chmodSync(python, 0o755);
  const backend = join(bin, "ccc-backend");
  writeFileSync(backend, `#!${python}\n# preserved uv backend\n`);
  chmodSync(backend, 0o755);
  const entry = join(bin, "ccc");
  writeFileSync(entry, "#!/usr/bin/env bun\n// dotfiles:ccc-index-entry\n");
  chmodSync(entry, 0o755);

  expect(
    (await cccPython(entry)).match({ ok: (value) => value, err: () => null }),
  ).toBe(python);
  const unrelated = join(bin, "other-wrapper");
  writeFileSync(unrelated, "#!/usr/bin/env bun\n");
  expect((await cccPython(unrelated)).isErr()).toBe(true);
});

describe("retrieval.toml", () => {
  const shipped = readFileSync(
    join(REPO_ROOT, "tools/repo-retrieve/retrieval.toml"),
    "utf8",
  );
  test("the shipped file carries the hardcoded values it replaced (pool since re-measured)", async () => {
    const loaded = await loadRetrievalConfig();
    const values = loaded.isOk()
      ? {
          recall: loaded.value.recall,
          pool: loaded.value.pool,
          priors: loaded.value.priors,
          local: loaded.value.thresholds.local,
          jev: loaded.value.thresholds.jev,
        }
      : `ERROR: ${loaded.error.message}`;
    expect(values).toStrictEqual({
      recall: 40,
      pool: 25,
      priors: { public: 1, documented: 0.5, private: -1.5, test: -1.5 },
      local: { strong: 4, likely: 1.5, hook: 7.5 },
      jev: { strong: 2.2, likely: 0, hook: 3.5 },
    }); // pool 40 -> 25: bench 2026-10-01
    const official = await loadRetrievalConfig();
    const officialEndpoint = official.isOk()
      ? official.value.jevEndpoint
      : `ERROR: ${official.error.message}`;
    expect(officialEndpoint).toStrictEqual({
      url: "https://api.typesafe.ai/v1/systemone",
      model: "jev-latest",
    });
    const resellerEndpoint = (
      await loadFromText(
        shipped.replace(
          'jev_provider = "typesafe"',
          'jev_provider = "jevtypesafeai"',
        ),
      )()
    ).match({
      ok: (config) => [
        config.jevEndpoint.url,
        config.jevEndpoint.whenExhausted ?? "missing",
      ],
      err: (error) => [`ERROR: ${error.message}`, ""],
    });
    expect(resellerEndpoint[0]).toBe("https://jevtypesafeai.com/api/v1/decide");
    expect(resellerEndpoint[1]).toContain('jev_provider = "typesafe"');
  });
  test("a bad value stops and names its key", async () => {
    const cases: [string, string, RegExp][] = [
      ["pool = 25", "pool = 41", /definition\.pool must be at most recall/u],
      ["recall = 40", "recall = 0", /definition\.recall must be an integer/u],
      [
        'jev_provider = "typesafe"',
        'jev_provider = "other"',
        /definition\.jev_provider must be one of/u,
      ],
      [
        'url = "https://api.typesafe.ai/v1/systemone"',
        'url = "http://api.typesafe.ai"',
        /jev_endpoints\.typesafe\.url/u,
      ],
      [
        "hook = 7.5",
        "hook = 3.0",
        /thresholds\.local\.hook must be at least strong/u,
      ],
      [
        "likely = 1.5",
        "likely = 5.0",
        /thresholds\.local\.likely must be below strong/u,
      ],
      [
        "documented = 0.5",
        'documented = "0.5"',
        /priors\.documented must be a finite number/u,
      ],
    ];
    for (const [from, to, err] of cases) {
      expect(shipped.includes(from)).toBe(true);
      const text = shipped.replace(from, to);
      const message = (await loadFromText(text)()).match({
        ok: () => "valid config unexpectedly accepted",
        err: (error) => error.message,
      });
      expect(message).toMatch(err);
    }
  });
});
