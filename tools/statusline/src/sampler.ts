// Timer-owned collectors. No render imports or invokes this entry point.
import { peek } from "@dotfiles/shared/src/peek.ts";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { acquireSamplerLock } from "#src/sampler-lock.ts";
import { dirname, join } from "node:path";
import { cli } from "cleye";
import { buildDataframe } from "#src/build-dataframe.ts";
import type { Sources } from "#src/build-dataframe.ts";
import { COLLECTOR_SOURCES } from "#src/collector-sources.ts";
import { sampleCodexRate } from "#src/codex-credit-sampler.ts";
import {
  discoverSessions,
  statusForSession,
  type AgentSession,
} from "#src/session-discovery.ts";
import {
  COLLECT_EVERY_MS,
  ownerStatePath,
  readOwnerState,
  repositoryRoot,
  type OwnerState,
} from "#src/owner-state.ts";
import { refreshRecoverHealth } from "#src/recover-health.ts";
import { writeCacheAsync } from "#src/bounded.ts";
import { jsonText, z } from "#src/zod.ts";
import {
  decodeError,
  ErrorWireSchema,
  thrown,
  toolFailed,
  toWire,
  wireError,
} from "#src/errors.ts";

const FailedSchema = z.object({ error: ErrorWireSchema });
import type { Dataframe } from "#src/dataframe.ts";
import type { SessionStatus } from "#src/session-status.ts";
import { CYAN2, ESC, RST } from "#src/ansi.ts";
import { repoChangesAsync } from "#src/repo-state.ts";
import { Err, Ok, Result } from "@dotfiles/shared/src/result.ts";
import { writeUsageSnapshotAsync } from "#src/usage-snapshot.ts";
import {
  writePresentation,
  type Presentation,
  type PresentationRow,
  type PresentationSession,
} from "#src/presentation.ts";
import { render } from "#src/format.ts";
import { readCoreRuns } from "#src/core-runs.ts";
import { agxStatusKey } from "#src/agx-snapshot.ts";
import { collectAgxStatus } from "#src/agx-collector.ts";
import { renderField } from "#src/field-state.ts";
import { version } from "#root/package.json";
import { readFleetSession } from "@dotfiles/shared/src/fleet-session.ts";
import { snapshotWithFleetFacts } from "#src/snapshot-rate.ts";

const plain = (value: string) =>
  value.replaceAll(new RegExp(`${ESC}\\[[0-9;]*m`, "gu"), "");

function presentationSessions(
  frames: Array<{ session: AgentSession; frame: Dataframe }>,
): PresentationSession[] {
  const rows: PresentationSession[] = [];
  for (const { session, frame } of frames) {
    const row: PresentationSession = {
      id: session.session_id,
      pid: session.pid,
      line: render(frame, {
        layout: "session",
        codex: session.vendor === "codex",
        source: "transcript",
      }),
    };
    if (session.process_generation !== undefined)
      row.process_generation = session.process_generation;
    rows.push(row);
  }
  return rows;
}

/** The transcript hook consumes these owner-written presentation snapshots. */
export async function publishSnapshots(
  payloads: SessionStatus[] = [],
  sampledFrames?: Dataframe[],
): Promise<void> {
  const frames =
    sampledFrames ??
    (await Promise.all(
      (payloads.length === 0 ? [{ cwd: process.cwd() }] : payloads).map(
        (payload) => buildDataframe(payload),
      ),
    ));
  const frame = frames[0];
  if (frame === undefined) return;
  const sys = render(frame, { layout: "snapshot" }).split("\n")[2] ?? "";
  const at = Temporal.Now.instant().epochMilliseconds;
  const root =
    process.env["STATUSLINE_CACHE_ROOT"] ??
    join(process.env["HOME"] ?? "", ".cache/claude");
  await writeCacheAsync(join(root, "statusline-sys.json"), {
    at,
    line: plain(sys),
    ansi: sys,
  });
  for (const df of frames) {
    await writeUsageSnapshotAsync(df, Math.floor(at / 1000));
    if (df.sid === undefined) continue;
    const sid = df.sid.replaceAll(/[^A-Za-z0-9_-]/gu, "_");
    const fleet = await readFleetSession(df.sid);
    const snapshot = snapshotWithFleetFacts(df, fleet);
    const rows = render(snapshot, { layout: "snapshot" })
      .split("\n")
      .slice(0, 2);
    await writeCacheAsync(join(root, "statusline-session", `${sid}.json`), {
      at,
      rows: rows.map((ansi) => ({ line: plain(ansi), ansi })),
    });
  }
}

// Old presentation caches are retired. Cleanup is owned by this sampler, never a render.
export async function cleanRetiredCaches(
  root = join(
    process.env["STATUSLINE_CACHE_ROOT"] ??
      join(process.env["HOME"] ?? "", ".cache/claude"),
    "statusline",
  ),
): Promise<void> {
  await Promise.all(
    ["fields", "renders", "sources"].map((name) =>
      rm(join(root, name), { recursive: true, force: true }),
    ),
  );
  const entries = await peek(readdir(root, { withFileTypes: true }), []);
  const cutoff = Temporal.Now.instant().epochMilliseconds - 60_000;
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".tmp"))
      .map(async (entry) => {
        const path = join(root, entry.name);
        const info = await peek(stat(path), null);
        if (info !== null && info.mtimeMs < cutoff)
          await rm(path, { force: true });
      }),
  );
}

export async function sample(
  payloads?: SessionStatus[],
  overrides: Partial<Sources> = {},
): Promise<void> {
  const sources = { ...COLLECTOR_SOURCES, ...overrides };
  const path = ownerStatePath();
  await mkdir(dirname(path), { recursive: true });
  // systemd removes its RuntimeDirectory even after a killed collector.
  const lock = process.env["STATUSLINE_SAMPLER_LOCK_DIR"] ?? `${path}.lock`;
  await using lockOwner = await acquireSamplerLock(lock);
  if (lockOwner === undefined) return;
  {
    const previous = await readOwnerState();
    const next: OwnerState = { schema: 1, fields: {} };
    const persist = (key: string, value: unknown) => {
      const prior = previous?.fields[key];
      const failed = FailedSchema.safeParse(value);
      const previousFailed = FailedSchema.safeParse(prior?.value);
      // A driver stall is a current observation, not a failed attempt to take a
      // reading. Keeping last-good VRAM here would conceal it behind GPU≈.
      const gpuStalled =
        failed.success && decodeError(failed.data.error)._tag === "GpuStalled";
      if (
        failed.success &&
        !gpuStalled &&
        prior !== undefined &&
        (key !== "liveAgxJobs" || prior.value !== null) &&
        !previousFailed.success
      ) {
        next.fields[key] = { ...prior, error: failed.data.error };
        return;
      }
      next.fields[key] = {
        at: Temporal.Now.instant().epochMilliseconds,
        value,
      };
    };
    // A value younger than `everyMs` that carries no error stands for this run too.
    // A line count that ran out of time waits as well: retrying it every run costs the most.
    const save = async (
      key: string,
      source: () => Promise<unknown>,
      everyMs = 0,
    ) => {
      const prior = previous?.fields[key];
      if (
        prior !== undefined &&
        prior.error === undefined &&
        (key.startsWith("changes:") ||
          !FailedSchema.safeParse(prior.value).success) &&
        Temporal.Now.instant().epochMilliseconds - prior.at < everyMs
      ) {
        next.fields[key] = prior;
        return;
      }
      const loaded = await source().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error: thrown(key, error) }),
      );
      if (!loaded.ok) {
        if (prior !== undefined)
          next.fields[key] = { ...prior, error: wireError(loaded.error) };
        return;
      }
      if (key === "liveAgxJobs" && loaded.value === undefined) {
        next.fields[key] = {
          at: Temporal.Now.instant().epochMilliseconds,
          value: null,
        };
        return;
      }
      const parsed = jsonText.safeParse(
        JSON.stringify(loaded.value, (_key, value: unknown) => {
          if (value instanceof Ok) {
            const current: unknown = value.value;
            return { value: current ?? null };
          }
          if (value instanceof Err) return { error: toWire(value.error) };
          return value;
        }),
      );
      if (!parsed.success) return;
      // Host load is stored per reading, so one failed reading keeps the others' last-good.
      if (key !== "hostLoad") {
        persist(key, parsed.data);
        return;
      }
      const metrics = z.record(z.string(), z.unknown()).safeParse(parsed.data);
      if (!metrics.success) return;
      for (const [metric, value] of Object.entries(metrics.data))
        persist(metric, value);
    };
    // Explicit payloads are scoped collector fixtures. Only the timer's no-argument
    // sample discovers the host; a fixture must not scan unrelated live rollouts.
    let sourceError: string | undefined;
    const discovery = await (
      payloads === undefined
        ? discoverSessions(
            process.cwd(),
            true,
            undefined,
            undefined,
            (reason) => {
              sourceError = reason;
            },
          )
        : Promise.resolve([])
    ).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: [], error: String(error) }),
    );
    const sessions = discovery.value;
    const error = discovery.error ?? sourceError;
    if (error === undefined) persist("sessions", sessions);
    else {
      next.fields["sessions"] = {
        at: Temporal.Now.instant().epochMilliseconds,
        value: null,
        error: wireError(
          toolFailed("session discovery", `session discovery failed: ${error}`),
        ),
      };
    }
    const home = process.env["HOME"] ?? "";
    const roots = new Set<string>();
    const configuredRepository = process.env["STATUSLINE_REPOSITORY_ROOT"];
    const candidates = [
      process.cwd(),
      join(home, "dotfiles"),
      // Optional operator-configured repository in addition to cwd and live sessions.
      ...(configuredRepository !== undefined && configuredRepository !== ""
        ? [configuredRepository]
        : []),
      ...sessions.map((session) => session.cwd),
      ...(payloads ?? []).flatMap((payload) =>
        payload.cwd === undefined ? [] : [payload.cwd],
      ),
    ];
    for (const candidate of candidates) {
      const root = await repositoryRoot(candidate);
      if (root !== undefined) roots.add(root);
    }
    // Health refresh has one caller under this lock and the systemd service's singleton.
    await refreshRecoverHealth();
    for (const { session_id, name } of sessions)
      persist(`name:${session_id}`, { value: name ?? null });
    // History refresh has its own budget and completes before current-rate collection.
    const codexRate = await sampleCodexRate(previous);
    await Promise.all([
      ...(
        [
          "identity",
          "rcState",
          "liveAgxJobs",
          "hostLoad",
          "storage",
          "codexRate",
          "jevUsage",
          "recoverHealth",
          "dispatchWarning",
        ] as const
      ).map((key) =>
        save(
          key,
          key === "codexRate" ? () => Promise.resolve(codexRate) : sources[key],
          key === "liveAgxJobs" ||
            key === "jevUsage" ||
            key === "dispatchWarning"
            ? COLLECT_EVERY_MS[key]
            : 0,
        ),
      ),
      ...[...roots].flatMap((root) => [
        save(`repo:${root}`, () => COLLECTOR_SOURCES.repoState(root)),
        save(
          `changes:${root}`,
          () => repoChangesAsync(root),
          COLLECT_EVERY_MS.changes,
        ),
      ]),
      ...[
        ...new Set([
          process.cwd(),
          ...roots,
          ...sessions.map((session) => session.cwd),
          ...(payloads ?? []).flatMap((payload) =>
            payload.cwd === undefined ? [] : [payload.cwd],
          ),
        ]),
      ].map((cwd) =>
        save(
          agxStatusKey(cwd),
          async () => {
            const result = await collectAgxStatus(cwd);
            return result.isOk()
              ? result.value
              : { error: toWire(result.error) };
          },
          COLLECT_EVERY_MS.agxStatus,
        ),
      ),
    ]);
    await Promise.all(
      sessions.map((session) =>
        save(`session:${session.session_id}`, () => statusForSession(session)),
      ),
    );
    await writeCacheAsync(`${path}.last-good`, next);
    await writeCacheAsync(path, next);
    const rows: PresentationRow[] = [];
    const snapshotFrames: Dataframe[] = [];
    for (const cwd of new Set([
      ...roots,
      ...sessions.map((session) => session.cwd),
    ])) {
      const selected = sessions.filter((session) => session.cwd === cwd);
      const frames = await Promise.all(
        selected.map(async (session) => ({
          session,
          frame: await buildDataframe(await statusForSession(session), {
            codex: session.vendor === "codex",
            ownerSnapshot: Promise.resolve(next),
          }),
        })),
      );
      const first =
        frames.find(({ session }) => session.vendor === "claude")?.frame ??
        frames[0]?.frame ??
        (await buildDataframe(
          { cwd },
          { ownerSnapshot: Promise.resolve(next) },
        ));
      snapshotFrames.push(...frames.map(({ frame }) => frame));
      const sessionIds = selected.map((session) => session.session_id);
      const routes = await readCoreRuns(process.env, null, cwd, sessionIds);
      rows.push({
        cwd,
        location: render(first, {
          layout: "location",
          collect: (key, label, state) => {
            if (key === "prompt-time")
              return `${ESC}[${CYAN2}m@@STATUSLINE_TIME@@${RST}`;
            if (key === "prompt-zone")
              return `${ESC}[38;5;240m@@STATUSLINE_ZONE@@${RST}`;
            return renderField(label, state);
          },
        }),
        sessions: presentationSessions(frames),
        shared: render(
          {
            ...first,
            routes: Result.ok(routes),
          },
          {
            layout: "shared",
            includeRunSource: false,
          },
        ),
        runSource: routes.runSource ?? {
          kind: "unknown",
          why: "snapshot unavailable",
        },
      });
    }
    const view: Presentation = {
      schema: 1,
      version,
      at: Temporal.Now.instant().epochMilliseconds,
      rows,
    };
    await writePresentation(view);
    // Reuse the exact session frames rendered above; do not reconstruct a poorer wire payload.
    await publishSnapshots(
      payloads,
      payloads === undefined && snapshotFrames.length > 0
        ? snapshotFrames
        : undefined,
    );
    await cleanRetiredCaches();
    await cleanSamplerLeftovers(dirname(path));
  }
}

/** Remove only this collector's abandoned atomic files, never another tool's state. */
export async function cleanSamplerLeftovers(root: string): Promise<void> {
  const entries = await peek(readdir(root), []);
  const cutoff = Temporal.Now.instant().epochMilliseconds - 60_000;
  await Promise.all(
    entries
      .filter((name) =>
        /^(?:owner\.json(?:\.view)?(?:\.last-good)?|disk-rate\.json)\..+\.tmp$/u.test(
          name,
        ),
      )
      .map(async (name) => {
        const path = join(root, name);
        const info = await peek(stat(path), null);
        if (info !== null && info.mtimeMs < cutoff)
          await rm(path, { force: true });
      }),
  );
}

if (import.meta.main) {
  const args = cli({
    name: "statusline-sampler",
    parameters: [],
    strictFlags: true,
  });
  if (args._.length > 0) {
    process.stderr.write("FATAL: statusline-sampler accepts no arguments\n");
    process.exitCode = 2;
  } else
    await sample().catch((error: unknown) => {
      process.stderr.write(`FATAL: ${String(error)}\n`);
      process.exitCode = 2;
    });
}
