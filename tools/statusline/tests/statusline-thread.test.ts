// A Codex session is drawn once, chosen by its own identity: never by being the newest in the folder.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isolatedStatuslineEnv } from "#tests/helpers.ts";

const script = join(REPO_ROOT, "tools/statusline/src/statusline.ts");
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(
    homes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
  );
});

const rollout = (id: string, model: string): string =>
  [
    {
      type: "session_meta",
      payload: {
        id,
        session_id: id,
        cwd: "/fixture/codex",
        model,
        originator: "codex-tui",
      },
    },
    { type: "turn_context", payload: { model, effort: "high" } },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");

/** A home with the session asked for and a newer one beside it. */
async function drawn(flags: readonly string[], runtimeId = "") {
  const home = await mkdtemp(join(tmpdir(), "statusline-thread-"));
  homes.push(home);
  const day = Temporal.Now.plainDateISO();
  const directory = join(
    home,
    ".codex/sessions",
    String(day.year),
    String(day.month).padStart(2, "0"),
    String(day.day).padStart(2, "0"),
  );
  await mkdir(directory, { recursive: true });
  for (const [at, id, model] of [
    ["00-00-00", "pinned-a", "gpt-6-luna"],
    ["00-00-01", "newer-b", "gpt-6-newer"],
  ] as const)
    await writeFile(
      join(directory, `rollout-2026-10-11T${at}-${id}.jsonl`),
      rollout(id, model),
    );
  const r = Bun.spawnSync([process.execPath, script, ...flags], {
    cwd: home,
    env: {
      ...isolatedStatuslineEnv({
        ...process.env,
        HOME: home,
        PWD: "/fixture/codex",
      }),
      CODEX_SESSION_ID: runtimeId,
    },
    timeout: 20_000,
  });
  return {
    code: r.exitCode,
    out: stripVTControlCharacters(r.stdout.toString()),
    error: r.stderr.toString(),
  };
}

test.each([
  { flags: ["--thread", "pinned-a"], runtimeId: "" },
  { flags: ["--codex"], runtimeId: "pinned-a" },
])("the session named is drawn, not a newer one: %j", async (chosen) => {
  const { code, out, error } = await drawn(chosen.flags, chosen.runtimeId);
  expect(code, error).toBe(0);
  expect(out).toContain("Session: pinned-a");
  expect(out).toContain("GPT-6-Luna");
  expect(out).not.toContain("GPT-6-Newer");
});

test.each([
  [["--thread", "missing-thread"], "missing-thread"],
  [["--thread", ""], "--thread requires a non-empty ID"],
  [["--thread", "pinned-a", "--cwd", "/fixture/codex"], "cannot be combined"],
  [["--thread", "pinned-a", "--pid", "1"], "cannot be combined"],
  [["--thread", "pinned-a", "--session", "other"], "cannot be combined"],
  [["--codex"], "missing Codex runtime identity"],
  [["sessions"], "takes options only"],
])("%j is refused with the reason", async (flags, why) => {
  const { code, out, error } = await drawn(flags);
  expect(code).toBe(2);
  expect(out).toBe("");
  expect(error).toContain(why);
});
