import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { stale } from "#src/errors.ts";
import {
  buildDataframe,
  type BuildDataframeOptions,
} from "#src/build-dataframe.ts";
import { readCodexRate } from "#src/codex-rate.ts";
import { readJevUsage } from "#src/jev-usage.ts";
import jevFixture from "#tests/fixtures/jev-usage-c6.json";
import { ClaudeStatuslineInputSchema } from "#src/adapters/claude-statusline.ts";
import { RATE_SOURCES, rateRow } from "#src/rate-limits.ts";
import { ESC } from "#src/ansi.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

// No removal per test: a value that came after its budget is still being stored when the test
// ends. The preload removes this process's TMPDIR, with every fixture, at exit.
const plain = (text: string) =>
  text.replaceAll(new RegExp(`${ESC}\\[[0-9;]*m`, "gu"), "");
const now = () => Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
const rateEvent = (percent = 3) =>
  JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        secondary: {
          used_percent: percent,
          window_minutes: 10080,
          resets_at: now() + 604800,
        },
      },
    },
  });

const quietSources = {
  identity: () =>
    Promise.resolve({
      email: undefined,
      accountWhy: undefined,
      rlModel: [],
      modelCapsWhy: undefined,
      wfOn: false,
    }),
  agentName: () => Promise.resolve(Result.ok(undefined)),
  rcState: () => Promise.resolve("unknown" as const),
  repoState: () => Promise.resolve({ branch: undefined, branchWhy: undefined }),

  hostLoad: () =>
    Promise.resolve({
      cpuPct: Result.err(stale("fixture", "fixture")),
      ram: Result.err(stale("fixture", "fixture")),
      vram: undefined,
    }),
  routes: () => Promise.resolve(undefined),
  dispatchWarning: () => Promise.resolve(undefined),
  storage: () => Promise.resolve(Result.ok([])),
  herdrReport: () => Promise.resolve(),
  codexRate: () => Promise.resolve(Result.ok(undefined)),
  jevUsage: () => Promise.resolve(Result.ok(undefined)),
} satisfies NonNullable<BuildDataframeOptions["sources"]>;

async function row(payload: unknown = {}, options: BuildDataframeOptions = {}) {
  const fieldStoreRoot = await mkdtemp(join(tmpdir(), "rate-slot-fields-"));
  const parsed = await ClaudeStatuslineInputSchema.safeParseAsync(payload);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return "";
  return plain(
    rateRow(
      await buildDataframe(parsed.data, {
        ...options,
        fieldStoreRoot,
        sources: { ...quietSources, ...options.sources },
      }),
    ),
  );
}
function expectSlots(text: string, absent: string) {
  const slots = text.slice("Rate: ".length).split(" | ");
  expect(slots).toHaveLength(RATE_SOURCES.length);
  RATE_SOURCES.forEach((source, index) => {
    expect(slots[index]).toStartWith(`${source} `);
  });
  expect(text).toContain(`${absent} n/a`);
}
async function files() {
  const root = await mkdtemp(join(tmpdir(), "rate-slots-"));
  const day = Temporal.Now.plainDateISO();
  const dir = join(
    root,
    String(day.year),
    String(day.month).padStart(2, "0"),
    String(day.day).padStart(2, "0"),
  );
  await mkdir(dir, { recursive: true });
  return {
    root,
    dir,
    file: join(dir, "rollout-newest.jsonl"),
    log: join(root, "mise"),
  };
}

const modes = [
  "missing",
  "empty",
  "no rate info",
  "unparseable",
  "read error",
  "timeout",
  "exception",
  "stale",
] as const;
test.each([...modes])("codex slot: %s", async (mode) => {
  const { root, dir, file } = await files();
  if (mode === "no rate info") {
    const older = join(dir, "rollout-older.jsonl");
    await writeFile(older, rateEvent());
    await utimes(older, now() - 60, now() - 60);
    await writeFile(file, JSON.stringify({ type: "session_meta" }));
  }
  if (mode === "unparseable") await writeFile(file, "{broken json}\n");
  if (mode === "read error" || mode === "stale") {
    await writeFile(file, rateEvent());
    if (mode === "read error") await chmod(file, 0);
    else await utimes(file, now() - 3600, now() - 3600);
  }
  const source = () =>
    readCodexRate(mode === "missing" ? join(root, "missing") : root);
  expect(mode === "read error" ? (await source()).isErr() : true).toBe(true);
  let codexSource = source;
  if (mode === "timeout") codexSource = () => new Promise(() => {});
  if (mode === "exception")
    codexSource = async () => {
      await Bun.file(join(root, "missing")).text();
      return Result.ok(undefined);
    };
  const text = await row(
    {},
    {
      sources: { codexRate: codexSource },
      budgets: { codexRate: mode === "timeout" ? 10 : 1000 },
    },
  );
  // Account usage belongs to the account, even when the newest session is empty.
  const noRateInfo = mode === "no rate info";
  const staleMode = mode === "stale";
  expect(noRateInfo ? text : "").toContain(noRateInfo ? "codex 7d  3%" : "");
  expect(noRateInfo ? text : "").toContain(noRateInfo ? "1m old" : "");
  expect(noRateInfo ? text : "").not.toContain(noRateInfo ? "codex n/a" : "x");
  expect(staleMode ? text : "").toContain(staleMode ? "codex 7d" : "");
  expect(staleMode ? text : "").toContain(staleMode ? "60m old" : "");
  if (!noRateInfo && !staleMode) expectSlots(text, "codex");
  const timeout = mode === "timeout";
  expect(timeout ? text : "").toContain(
    timeout ? "codex rate timeout 10ms" : "",
  );
});

test.each([...modes])("Jev slot: %s", async (mode) => {
  const { root, log } = await files();
  if (mode === "empty") await writeFile(log, "");
  if (mode === "no rate info")
    await writeFile(
      log,
      JSON.stringify({
        kind: "run",
        started_at: Temporal.Now.instant().toString(),
        pick: {},
      }),
    );
  if (mode === "unparseable") await writeFile(log, "{broken json}\n");
  if (mode === "stale")
    await standIn(
      log,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ ...jevFixture, to: "2020-01-01T00:00:00Z" }))});`,
    );
  if (mode === "read error") {
    await writeFile(
      log,
      `#!${process.execPath}
process.stdout.write(${JSON.stringify(JSON.stringify(jevFixture))});`,
      { mode: 0o755 },
    );
    await chmod(log, 0);
  }
  const source = () =>
    readJevUsage(
      Temporal.Instant.from(jevFixture.captured_at).epochMilliseconds,
      {
        ...process.env,
        PATH: mode === "missing" ? join(root, "missing") : root,
      },
    );
  expect(mode === "read error" ? (await source()).isErr() : true).toBe(true);
  let jevSource = source;
  if (mode === "timeout") jevSource = () => new Promise(() => {});
  if (mode === "exception")
    jevSource = async () => {
      await Bun.file(join(root, "missing")).text();
      return Result.ok(undefined);
    };
  const text = await row(
    {},
    {
      sources: { jevUsage: jevSource },
      budgets: { jevUsage: mode === "timeout" ? 10 : 1000 },
    },
  );
  expectSlots(text, "Jev");
  expect(mode === "timeout" ? text : "").toContain(
    mode === "timeout" ? "Jev usage timeout 10ms" : "",
  );
});

// Claude windows come from stdin, so filesystem failures apply to its supplemental caps
// source, rather than a sessions directory. The same failure table exercises that boundary.
test.each([...modes])("claude slot: %s", async (mode) => {
  let payload: unknown = {};
  if (mode === "empty") payload = { rate_limits: {} };
  if (mode === "no rate info")
    payload = { rate_limits: { five_hour: {}, seven_day: {} } };
  if (mode === "unparseable")
    payload = {
      rate_limits: { five_hour: "bad", seven_day: { used_percentage: "bad" } },
    };
  if (mode === "stale")
    payload = {
      rate_limits: { five_hour: { used_percentage: 20, resets_at: now() - 1 } },
    };
  let identitySource = quietSources.identity;
  if (mode === "timeout") identitySource = () => new Promise(() => {});
  if (mode === "read error" || mode === "exception")
    identitySource = async () => {
      await Bun.file("/definitely/missing/rate-slot-identity").text();
      return quietSources.identity();
    };
  const text = await row(payload, {
    sources: { identity: identitySource },
    budgets: { identity: mode === "timeout" ? 10 : 1000 },
  });
  const staleMode = mode === "stale";
  const unreadable = mode === "no rate info" || mode === "unparseable";
  const other = !staleMode && !unreadable;
  const noneText =
    mode === "empty"
      ? "claude none (no rate-limit window sent)"
      : "claude none (no API response yet)";
  const modelCaps = other && (mode === "read error" || mode === "exception");
  expect(staleMode ? text : "").toContain(staleMode ? "5h 20%" : "");
  expect(staleMode ? text : "").toContain(staleMode ? "old" : "");
  if (unreadable) expectSlots(text, "5h");
  expect(unreadable ? text : "").toContain(
    unreadable ? "7d n/a (input has an unreadable Claude 7d rate limit)" : "",
  );
  expect(unreadable ? text : "").toContain(
    unreadable ? "5h n/a (input has an unreadable Claude 5h rate limit)" : "",
  );
  if (other) expectSlots(text, "codex");
  expect(other ? text : "").toContain(other ? noneText : "");
  expect(modelCaps ? text : "").toContain(
    modelCaps ? "model caps n/a (account unavailable: " : "",
  );
  expect(mode === "timeout" ? text : "").toContain(
    mode === "timeout" ? "account timeout 10ms" : "",
  );
});

test("all known provider values and resets remain in their slots", async () => {
  const { root, file, log } = await files();
  await writeFile(file, rateEvent());
  // A shell fake: starting Bun for it took the provider's whole second on a busy machine.
  await standIn(
    log,
    `#!/bin/sh\nprintf '%s' '${JSON.stringify(jevFixture)}'\n`,
  );
  // macOS takes hundreds of milliseconds to start a new executable the first time, out of the
  // same second: this run pays it.
  Bun.spawnSync([log]);
  const text = await row(
    {
      rate_limits: {
        five_hour: { used_percentage: 15, resets_at: now() + 3600 },
      },
    },
    {
      sources: {
        codexRate: () => readCodexRate(root),
        jevUsage: () =>
          readJevUsage(
            Temporal.Instant.from(jevFixture.captured_at).epochMilliseconds,
            { ...process.env, PATH: root },
          ),
      },
    },
  );
  expect(text).toContain("claude 5h 15% ⟳");
  expect(text).toContain(" | codex 7d  3% ⟳");
  expect(text).toContain(" | Jev 7d spend $0.04");
});

test("empty Codex retains its slot and finite credits render without windows", () => {
  const absent = plain(rateRow({ rlModel: [] }));
  expectSlots(absent, "codex");
  const credits = plain(
    rateRow({
      rlModel: [],
      codexRate: { windows: [], credits: "10", mtimeMs: now() * 1000 },
    }),
  );
  expect(credits).toContain("codex credits 10");
  expect(credits).not.toContain("codex n/a");
});

test("an empty rollout file keeps codex n/a", async () => {
  const { root, file } = await files();
  await writeFile(file, "");
  expectSlots(
    await row({}, { sources: { codexRate: () => readCodexRate(root) } }),
    "codex",
  );
});

test("unrelated writes cannot freshen an old Codex rate event", async () => {
  const { root, file } = await files();
  await writeFile(
    file,
    rateEvent().replace(
      '"type":"event_msg"',
      `"timestamp":"${Temporal.Now.instant().subtract({ hours: 2 }).toString()}","type":"event_msg"`,
    ) + '\n{"type":"response_item"}\n',
  );
  const text = await row(
    {},
    { sources: { codexRate: () => readCodexRate(root) } },
  );
  expect(text).toContain("codex 7d");
  expect(text).toContain("120m old");
});

test("completed sources cannot bypass an exhausted budget", async () => {
  const text = await row(
    {},
    {
      sources: {
        identity: quietSources.identity,
        codexRate: () =>
          Promise.resolve(
            Result.ok({
              windows: [{ minutes: 10080, percent: 3 }],
              mtimeMs: now() * 1000,
            }),
          ),
        jevUsage: () => Promise.resolve(Result.ok({ costUsd: 0.04 })),
      },
      budgets: { identity: 0, codexRate: 0, jevUsage: 0 },
    },
  );
  expectSlots(text, "codex");
  expectSlots(text, "Jev");
  expect(text).toContain("claude none (no API response yet)");
  expect(text).toContain("model caps n/a (account timeout 0ms)");
  expect(text).toContain("codex rate timeout 0ms");
  expect(text).toContain("Jev usage timeout 0ms");
});

test.each([...RATE_SOURCES])(
  "a renderer exception is contained within the %s slot",
  (source) => {
    const text = plain(
      rateRow({
        rlModel: [],
        rl5: source === "claude" ? 3 : undefined,
        rl5Reset: source === "claude" ? 1e20 : undefined,
        codexRate:
          source === "codex"
            ? {
                windows: [{ minutes: 10080, percent: 3, reset: 1e20 }],
                mtimeMs: now() * 1000,
              }
            : undefined,
        jevUsage:
          source === "Jev"
            ? Object.defineProperty({ costUsd: undefined }, "costUsd", {
                get: () => Temporal.Instant.from("invalid").epochMilliseconds,
              })
            : undefined,
      }),
    );
    expectSlots(text, source);
  },
);
