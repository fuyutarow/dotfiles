import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";
import { checkBunRuntime, type Ctx } from "#root/doctor.ts";

const scratch = await mkdtemp(join(tmpdir(), "bun-runtime-min-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));
const Package = jsonOf(z.object({ engines: z.object({ bun: z.string() }) }));

test("minimum has one declaration per manifest and mise satisfies it", async () => {
  const source = await Bun.file(join(REPO_ROOT, "package.json")).text();
  const manifest = Package.safeParse(source);
  expect(manifest.success).toBe(true);
  if (!manifest.success) return;
  expect(source.match(/"bun"\s*:/gu)).toHaveLength(1);
  expect(manifest.data.engines.bun).toBe(">=1.4.3");
  // The pin (tasks: bun lint, bun fmt) may be ahead of the minimum, which every Bun that runs a hook
  // or a bin must meet, Homebrew's included.
  const Mise = z.object({ tools: z.object({ bun: z.string() }) });
  const mise = Mise.safeParse(
    Bun.TOML.parse(await Bun.file(join(REPO_ROOT, "mise.toml")).text()),
  );
  expect(mise.success).toBe(true);
  if (!mise.success) return;
  const pin = mise.data.tools.bun;
  const Lock = z.object({
    tools: z.object({
      bun: z
        .array(
          z.object({
            version: z.string(),
            specifiers: z.array(z.string()),
          }),
        )
        .length(1),
    }),
  });
  const locked = Lock.safeParse(
    Bun.TOML.parse(await Bun.file(join(REPO_ROOT, "mise.lock")).text()),
  );
  expect(locked.success).toBe(true);
  if (!locked.success) return;
  const bun = locked.data.tools.bun[0];
  expect(bun?.version).toBe(pin);
  expect(bun?.specifiers).toStrictEqual([pin]);
  expect(Bun.semver.satisfies(pin, manifest.data.engines.bun)).toBe(true);
});

test("runtime gate names the executable and fix and reads the manifest minimum", async () => {
  const ctx: Ctx = {
    home: scratch,
    dotfiles: scratch,
    isMac: false,
    isWsl: false,
    isCoreBox: false,
  };
  await writeFile(
    join(scratch, "package.json"),
    JSON.stringify({ engines: { bun: ">=999.0.0" } }),
  );
  const rejected = await checkBunRuntime(ctx);
  expect(rejected.verdict).toBe("FAIL");
  expect(rejected.detail).toContain(process.execPath);
  expect(rejected.fix).toContain("mise install bun");
  await writeFile(
    join(scratch, "package.json"),
    JSON.stringify({ engines: { bun: ">=1.0.0" } }),
  );
  expect((await checkBunRuntime(ctx)).verdict).toBe("PASS");
});

test.each(["1.4.2", "1.4.3"])(
  "doctor probes Homebrew %s even outside PATH",
  async (version) => {
    const { mkdir } = await import("node:fs/promises");
    const { checkBunFloor } = await import("#root/doctor.ts");
    const fixture = await mkdtemp(join(scratch, "brew-"));
    const homebrew = join(fixture, "homebrew");
    const binary = join(homebrew, "bin/bun");
    await mkdir(join(homebrew, "bin"), { recursive: true });
    await standIn(binary, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
    const result = await checkBunFloor(
      {
        home: fixture,
        dotfiles: REPO_ROOT,
        isMac: false,
        isWsl: false,
        isCoreBox: false,
      },
      homebrew,
      "/usr/bin:/bin",
    );
    expect(result.verdict).toBe(version === "1.4.2" ? "FAIL" : "PASS");
    expect(JSON.stringify(result)).toContain(binary);
    expect(JSON.stringify(result)).toContain(version);
  },
);
