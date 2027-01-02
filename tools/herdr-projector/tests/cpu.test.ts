import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFleetSession } from "@dotfiles/shared/src/fleet-session.ts";

// Fails the test by name; a call, so the expectation is not written inside a branch.
const failTest = (why: string): never => expect.unreachable(why);
// A value a test requires: its absence fails the test with this message.
const present = <T>(value: T | undefined, why: string): T =>
  value ?? failTest(why);

// No time limit of its own on a CLI child: the test's limit bounds it. A child still running when the
// test ends (a timeout, a failed expectation) is killed here so it never outlives the test.
const children = new Set<Bun.Subprocess>();
afterEach(async () => {
  for (const child of children) {
    child.kill("SIGKILL");
    await child.exited;
  }
  children.clear();
});

test("CLI caches unchanged cycles, invalidates inputs, and retries failed writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "projector-cycle-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
  const fixture = join(root, "herdr");
  // A shell stand-in: the projector gives each herdr call 2.5 s, so it must start quickly.
  await standIn(
    fixture,
    `#!/bin/sh
if [ "$1" = agent ]; then
  exec /bin/cat "$AGENTS_FILE"
elif [ "$2" = rename ] || [ "$2" = report-metadata ]; then
  echo apply >> "$CALLS_FILE"
  if [ -e "$FAIL_FILE" ]; then exit 1; fi
fi
`,
  );
  const agentsFile = join(root, "agents.json");
  const callsFile = join(root, "calls");
  const failFile = join(root, "fail");
  const agents: Array<{
    agent: string;
    pane_id: string;
    tab_id: string;
    cwd: string;
    agent_session?: { value: string };
  }> = [
    {
      agent: "codex",
      pane_id: "pane",
      tab_id: "tab",
      cwd: "/project",
    },
  ];
  const today = Temporal.Now.plainDateISO();
  const day = join(
    root,
    ".codex",
    "sessions",
    String(today.year),
    String(today.month).padStart(2, "0"),
    String(today.day).padStart(2, "0"),
  );
  await mkdir(day, { recursive: true });
  await Bun.write(
    join(day, "rollout-tui.jsonl"),
    `${JSON.stringify({ type: "session_meta", payload: { originator: "codex-tui", cwd: "/project", id: "sid-1" } })}\n`,
  );
  const writeAgents = () =>
    Bun.write(agentsFile, JSON.stringify({ result: { agents } }));
  await writeAgents();
  const cycle = async (args: string[] = []) => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "tools/herdr-projector/src/herdr-projector.ts"),
        ...args,
      ],
      {
        env: {
          ...process.env,
          PATH: root,
          HOME: root,
          XDG_RUNTIME_DIR: root,
          AGENTS_FILE: agentsFile,
          CALLS_FILE: callsFile,
          FAIL_FILE: failFile,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    children.add(child);
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exit };
  };
  const preview = await cycle(["--dry-run"]);
  expect(preview.exit).toBe(0);
  expect(preview.stdout).toContain("wouldApply");
  expect(await Bun.file(callsFile).exists()).toBe(false);
  expect(await Bun.file(join(root, "herdr-projector")).exists()).toBe(false);
  // One rename and two report calls: the codex pane's 20 token entries split at herdr's 16 limit.
  expect((await cycle()).exit).toBe(0);
  expect(await readFile(callsFile, "utf8")).toBe("apply\napply\napply\n");
  expect((await cycle()).stdout).toContain("unchanged");
  expect(await readFile(callsFile, "utf8")).toBe("apply\napply\napply\n");
  // Same-cwd rollout and fleet records are ignored until Herdr reports that exact ID.
  expect(
    (
      await writeFleetSession(
        {
          schema: 1,
          session_id: "sid-1",
          vendor: "codex",
          name: "project-agt_abcd",
          model: "gpt-6.1-sol",
          effort: "medium",
          ctx: { tokens: 10, pct: 1 },
          rate: { na: true, why: "not available" },
          cwd: "/project",
          pane_id: null,
          updated_at: Temporal.Now.instant().toString(),
        },
        { XDG_RUNTIME_DIR: root },
      )
    ).isOk(),
  ).toBe(true);
  expect((await cycle()).stdout).toContain("unchanged");
  const agent = present(agents[0], "missing agent fixture");
  agent.agent_session = { value: "sid-1" };
  await writeAgents();
  // An untrusted non-UUID registration is erased before fingerprinting.
  expect((await cycle()).stdout).toContain("unchanged");
  agent.tab_id = "new-tab";
  await writeAgents();
  await Bun.write(failFile, "fail");
  expect((await cycle()).exit).toBe(1);
  expect((await cycle()).exit).toBe(1);
  await rm(failFile);
  expect((await cycle()).exit).toBe(0);
  expect((await cycle()).stdout).toContain("unchanged");
  // Corrupt runtime cache is a miss, never a reason to skip projection.
  const cache = new Bun.Glob("*.json").scan({
    cwd: join(root, "herdr-projector"),
    absolute: true,
  });
  for await (const path of cache) await Bun.write(path, "corrupt");
  expect((await cycle()).stdout).not.toContain("unchanged");
}, 60_000); // spawns several CLI cycles; ~11 s on a loaded host, above bun's 5 s default
