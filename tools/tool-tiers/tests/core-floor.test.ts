import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCoreFloor, type FloorIO } from "#src/core-floor.ts";

test("a timed-out installation observation is not reported as absence", async () => {
  const result = await checkCoreFloor(
    {
      read: (tool) => Promise.resolve(`${tool} 9.0.0`),
      installed: (tool) =>
        Promise.resolve(tool === "agx" ? { stderr: "", timeout: true } : true),
      upgrade: () => Promise.resolve(),
    },
    false,
  );
  expect(result.detail).toBe("agx: probe timed out; retry the check");
});

test.each([
  [
    "a program in the Cellar is the declared package, without a brew command",
    true,
    0,
  ],
  ["another program of that name is not", false, 1],
] as const)(
  "%s",
  async (label, packaged, exit) => {
    expect(label).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), "core-floor-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const tool of ["agx", "semlint"]) {
      const home = packaged ? join(dir, "Cellar", tool, "9.0.0/bin") : dir;
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, tool), `#!/bin/sh\necho '${tool} 9.0.0'\n`);
      // executable-ok: core-floor judges where the command's real file is, which a link would change
      chmodSync(join(home, tool), 0o755);
      symlinkSync(join(home, tool), join(bin, tool));
    }
    const child = Bun.spawn(
      [process.execPath, join(REPO_ROOT, "tools/tool-tiers/src/core-floor.ts")],
      {
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(9000),
        killSignal: "SIGKILL",
      },
    );
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(exit);
  },
  10_000,
);

const untrusted = {
  stderr:
    "Refusing to load formula fuyutarow/tap/semlint from untrusted tap fuyutarow/tap. Run `brew trust fuyutarow/tap`.",
};

test.each(["read", "installed", "upgrade"])(
  "untrusted tap during %s names the trust repair",
  async (phase) => {
    const io: FloorIO = {
      read: (tool) => {
        if (phase === "read" && tool === "semlint")
          return Promise.resolve(untrusted);
        return Promise.resolve(
          tool === "agx" ? "agx 1.13.14" : "semlint 0.2.1",
        );
      },
      installed: (tool) =>
        Promise.resolve(
          phase === "installed" && tool === "semlint" ? untrusted : true,
        ),
      upgrade: () =>
        Promise.resolve(phase === "upgrade" ? untrusted : undefined),
    };
    const result = await checkCoreFloor(io, true);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain(
      "untrusted tap fuyutarow/tap; repair: brew trust fuyutarow/tap",
    );
    expect(result.fix).toBe("brew trust fuyutarow/tap");
  },
);

test("floor upgrades only outdated tap tools and rechecks them", async () => {
  const versions = { agx: "1.13.14", semlint: "0.2.1" };
  const upgraded: string[] = [];
  const io: FloorIO = {
    read: (tool) => Promise.resolve(`${tool} ${versions[tool]}`),
    installed: () => Promise.resolve(true),
    upgrade: (tool) => {
      upgraded.push(tool);
      versions[tool] = "1.22.8";
      return Promise.resolve();
    },
  };
  expect((await checkCoreFloor(io, true)).ok).toBe(true);
  expect(upgraded).toStrictEqual(["agx"]);
  expect((await checkCoreFloor(io, true)).ok).toBe(true);
  expect(upgraded).toStrictEqual(["agx"]);
});

test("floor fails loudly when upgrade does not reach the floor", async () => {
  const io: FloorIO = {
    read: (tool) =>
      Promise.resolve(`${tool} ${tool === "agx" ? "1.13.14" : "0.2.1"}`),
    installed: () => Promise.resolve(true),
    upgrade: () => Promise.resolve(),
  };
  expect(await checkCoreFloor(io, true)).toStrictEqual({
    ok: false,
    detail: "agx: installed 1.13.14, required 1.22.8; repair: mise run up",
  });
});

test("floor upgrades semlint when needed and rejects a still-old result", async () => {
  const upgraded: string[] = [];
  const io: FloorIO = {
    read: (tool) =>
      Promise.resolve(tool === "semlint" ? "semlint 0.2.0" : "agx 1.22.8"),
    installed: () => Promise.resolve(true),
    upgrade: (tool) => {
      upgraded.push(tool);
      return Promise.resolve();
    },
  };
  expect((await checkCoreFloor(io, true)).detail).toBe(
    "semlint: installed 0.2.0, required 0.2.1; repair: mise run up",
  );
  expect(upgraded).toStrictEqual(["semlint"]);
});

test.each([false, true])(
  "unexpected semlint output fails the floor (formula installed: %s)",
  async (installed) => {
    const upgraded: string[] = [];
    const io: FloorIO = {
      read: (tool) =>
        Promise.resolve(tool === "semlint" ? "other 2.9.8" : "agx 1.22.8"),
      installed: (tool) =>
        Promise.resolve(tool === "semlint" ? installed : true),
      upgrade: (tool) => {
        upgraded.push(tool);
        return Promise.resolve();
      },
    };
    expect(await checkCoreFloor(io, true)).toStrictEqual({
      ok: false,
      detail:
        "semlint: fuyutarow/tap/semlint not installed or PATH semlint is unavailable; repair: mise run up",
    });
    expect(upgraded).toStrictEqual([]);
  },
);
