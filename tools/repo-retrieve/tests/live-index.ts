// The live half of rr-lang-filter.test.ts: ccc's own language partition, on the running index of ~/dotfiles.
// Consumer: `mise run test:live`; a clone without an index cannot run it, so it is not named *.test.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

setDefaultTimeout(60_000);
const ROUTER = join(REPO_ROOT, "tools/repo-retrieve/src/repo-retrieve.ts");
// The indexed ccc root the workspace is a worktree of; the workspace itself is not indexed.
const INDEXED_ROOT = join(userInfo().homedir, "dotfiles");
const DB_ROOT_DECLARATION = join(REPO_ROOT, "config/cocoindex/db-root");

// Environment for a search against the live daemon.
//  - bunfig.toml's test preload points HOME at a throwaway directory, but ccc finds its daemon
//    through HOME, so the real one is restored (otherwise ccc waits for a daemon that is not
//    there and may start a second, unmanaged one).
//  - The index DB, and with it the INDEXED_AT freshness watermark, lives where the one
//    declaration config/cocoindex/db-root says (config/zsh/zshenv exports it for interactive clients). A
//    verify environment without zshenv has no mapping and would look for the watermark inside
//    the repo, report NO_INDEX (exit 3) and ask for a reindex of the shared root; so the mapping
//    is derived from the declaration here, exactly as config/zsh/zshenv does.
function liveEnv(): Record<string, string | undefined> {
  const home = userInfo().homedir;
  const root = readFileSync(DB_ROOT_DECLARATION, "utf8").trim();
  return {
    ...process.env,
    HOME: home,
    COCOINDEX_CODE_DB_PATH_MAPPING: `${home}=${join(home, root)}`,
  };
}

const resultLanguages = (stdout: string): string[] =>
  [...stdout.matchAll(/^File: \S+ \[([^\]]+)\]$/gmu)].map(
    (match) => match[1] ?? "",
  );

describe("a real search through this workspace's entry in the indexed root", () => {
  test("rr about --lang markdown returns only Markdown hits", () => {
    const result = spawnSync(
      process.execPath,
      [
        ROUTER,
        "about",
        "language filter for semantic search",
        "--lang",
        "markdown",
        "--limit",
        "5",
      ],
      {
        cwd: INDEXED_ROOT,
        encoding: "utf8",
        timeout: 50_000,
        env: liveEnv(),
      },
    );

    // Exit 3 is NO_INDEX (stale index); the stderr is shown so a busy or stale daemon is
    // reported, never skipped.
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({
      status: 0,
    });
    const languages = resultLanguages(result.stdout ?? "");
    expect(languages.length).toBeGreaterThan(0);
    expect(new Set(languages)).toStrictEqual(new Set(["markdown"]));
    expect(result.stdout).toContain("RESULT: PASS route=concept engine=ccc");
  });
});
