import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { $ } from "bun";
import { access } from "node:fs/promises";
import { basename, join } from "node:path";
import { registeredRepos } from "#root/workspace-repos.ts";
import { consola } from "consola";
import { Result } from "@dotfiles/shared/src/result.ts";

// ~/Workspace の全 git repo の配線健全性を一望する (scaffolding-repositories の floor を
// 横断実行)。dotfiles 自身の `lint` には入れない。他 repo の状態で dotfiles の gate が落ちる
// のは結合の誤りである。強制は各 repo の check が持ち、ここは差分を見るための眺めに徹する。
async function main(): Promise<number> {
  const check =
    process.env["WIRING_CHECK"] ??
    join(
      REPO_ROOT,
      "agents/skills/wiring-repositories/scripts/wiring-check.ts",
    );
  if (
    !(
      await Result.tryPromise({
        try: () => access(check),
        catch: (e: unknown) => e,
      })
    ).isOk()
  ) {
    consola.error(`repos:audit: scaffold-check not found at ${check}`);
    return 2;
  }

  const root =
    process.env["WORKSPACE_ROOT"] ?? `${process.env["HOME"]}/Workspace`;
  const dirs = await registeredRepos(process.env["HOME"] ?? "", root);

  let rc = 0;
  for (const d of dirs) {
    const name = basename(d.replace(/\/$/u, ""));
    const res = await $`bun ${check} --repo ${d} --audit 2>&1`
      .quiet()
      .nothrow();
    if (res.exitCode !== 0) rc = 1;
    const out = res.stdout.toString().replace(/\n$/u, "");
    const n = (out.match(/^FAIL/gmu) ?? []).length;
    consola.info(
      `\n=== ${name.padEnd(16)} ${n} FAIL ===\n${out
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}`,
    );
  }
  return rc;
}

process.exitCode = await main();
