import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { expect, test } from "bun:test";
import { roots } from "@dotfiles/scripts/knip-gate.ts";

test("Codex prompt and shell hook expose their production entries", async () => {
  const entries = await roots(REPO_ROOT);
  expect(entries).toContain("agents/codex/hooks/quote-command.ts");
  expect(entries).toContain("agents/codex/hooks/enforce-reply-rules.ts");
});
