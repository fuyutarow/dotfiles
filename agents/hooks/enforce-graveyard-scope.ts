// PreToolUse gate (matcher: Bash), Claude Code and Codex — the transport adapter for graveyard-scope.ts.
// Policy (what names a graveyard other than the declared one) lives in graveyard-scope.ts.
//
// FAIL CLOSED (run.sh --fail-closed): an unreadable payload or a runtime error denies.

import { Result } from "@dotfiles/shared/src/result.ts";
import { guardBash } from "#root/lib.ts";
import {
  declaredGraveyard,
  graveyardViolations,
} from "#root/graveyard-scope.ts";

await guardBash("graveyard-scope", ({ command, cwd }) => {
  const violations = graveyardViolations(command, cwd);
  return Result.ok(
    violations.length === 0
      ? undefined
      : `${violations.join("; ")}. ` +
          `The declared graveyard is ${declaredGraveyard()}. ` +
          `Run plain \`rip <targets>\` (it uses the declared graveyard) or name it as ` +
          `\`--graveyard "$RIP_GRAVEYARD"\`. disk-reclaim reclaims only graveyards it can see, ` +
          `so another graveyard is never reclaimed.`,
  );
});
