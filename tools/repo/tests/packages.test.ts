import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

type Brew = {
  /** What `brew leaves --installed-on-request` lists: a dependency is not in it. */
  leaves: string[];
  leavesExit?: number;
  uninstallExit?: number;
};

/** Runs packages.ts on the declarations of this checkout; PATH holds the fakes and no folder with a real brew. */
async function run(brew: Brew | undefined, ...args: string[]) {
  const bin = mkdtempSync(join(tmpdir(), "packages-"));
  roots.push(bin);
  const calls = join(bin, "calls");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake("mise", `echo "mise $*" >> '${calls}'`);
  if (brew !== undefined)
    fake(
      "brew",
      `echo "brew $* autoremove-off=\${HOMEBREW_NO_AUTOREMOVE:-no}" >> '${calls}'
if [ "$1" = leaves ]; then
  printf '%s\\n' ${brew.leaves.join(" ")}
  exit ${brew.leavesExit ?? 0}
fi
exit ${brew.uninstallExit ?? 0}`,
    );
  const child = Bun.spawn(
    [process.execPath, join(REPO_ROOT, "tools/repo/packages.ts"), ...args],
    {
      env: { ...process.env, PATH: `${bin}:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const called = existsSync(calls)
    ? readFileSync(calls, "utf8").trim().split("\n")
    : [];
  return {
    code,
    stdout,
    stderr,
    uninstalls: called.filter((line) => line.startsWith("brew uninstall")),
    mise: called.filter((line) => line.startsWith("mise ")),
  };
}

const removal = "brew uninstall --formula poppler autoremove-off=1";

test("a formula declared absent that a person installed is removed, and an undeclared one stays", async () => {
  for (const args of [[], ["--upgrade"]]) {
    const result = await run({ leaves: ["julia", "poppler"] }, ...args);
    expect(result.code).toBe(0);
    expect(result.uninstalls).toStrictEqual([removal]);
    expect(result.stdout).toContain("removing poppler");
    expect(result.mise).toHaveLength(1);
  }
});

test("nothing is removed when it is not installed or is only a dependency", async () => {
  const result = await run({ leaves: ["julia"] }, "--upgrade");
  expect(result.code).toBe(0);
  expect(result.uninstalls).toStrictEqual([]);
  expect(result.stdout).toContain("nothing declares them: julia (");
  expect(result.stdout).toContain('`{ state = "absent" }` in mise.toml');
});

test("without a brew there is nothing to remove", async () => {
  const result = await run(undefined);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.mise).toHaveLength(1);
});

test("a failed uninstall is told, ends nonzero, and mise still runs", async () => {
  const result = await run({ leaves: ["poppler"], uninstallExit: 1 });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("brew uninstall poppler failed");
  expect(result.mise).toHaveLength(1);
});

test("a failed brew leaves is told, removes nothing, ends nonzero, and mise still runs", async () => {
  for (const args of [[], ["--upgrade"]]) {
    const result = await run({ leaves: ["poppler"], leavesExit: 1 }, ...args);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("brew leaves failed");
    expect(result.uninstalls).toStrictEqual([]);
    expect(result.mise).toHaveLength(1);
  }
});
