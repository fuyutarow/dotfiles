// Compatibility coverage for legacy enriched rows; production uses owner facts only.
import { Result } from "@dotfiles/shared/src/result.ts";
import { buildDataframe } from "#src/build-dataframe.ts";
import { COLLECTOR_SOURCES } from "#src/collector-sources.ts";
import { ClaudeStatuslineInputSchema } from "#src/adapters/claude-statusline.ts";
import { agxRouteRunsAsync } from "#src/dispatch-runs.ts";
import { render } from "#src/format.ts";
import { jsonOf } from "#src/zod.ts";
const data = await jsonOf(ClaudeStatuslineInputSchema).safeParseAsync(
  await Bun.stdin.text(),
);
if (!data.success) process.exitCode = 2;
else
  process.stdout.write(
    render(
      await buildDataframe(data.data, {
        sources: {
          ...COLLECTOR_SOURCES,
          liveAgxJobs: () => Promise.resolve(undefined),
          routes: async (sessionId) =>
            Result.ok(await agxRouteRunsAsync(process.env, sessionId, true)),
        },
      }),
    ),
  );
