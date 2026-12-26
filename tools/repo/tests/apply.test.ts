// The task `apply` is the one list of what a machine needs (mise/tasks/deploy.toml).
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { miseTasks } from "@dotfiles/shared/src/mise-tasks.ts";
import { expect, test } from "bun:test";

const SYSTEMS = ["apply:linux", "apply:wsl", "apply:macos"];

test.each([
  // Codex's hooks name the reason-network executable, and are left out where it is absent.
  ["apply:links", "reason-network:install"],
  // An MCP server whose command is absent is skipped.
  ["apply:agents", "reason-network:install"],
  ["apply:agents", "core:install"],
  // Both write Codex's config.toml.
  ["codex:config", "apply:agents"],
  // The units that it enables are links.
  ["apply:wsl", "apply:links"],
])("%s runs after %s", async (step, before) => {
  const tasks = (await miseTasks(REPO_ROOT)).unwrap();
  expect(tasks[step]?.["wait_for"]).toContain(before);
});

test("only a step that nobody types is skipped when nothing changed", async () => {
  const tasks = (await miseTasks(REPO_ROOT)).unwrap();
  const skipped = Object.keys(tasks).filter(
    (name) => tasks[name]?.["sources"] !== undefined,
  );
  expect(skipped.toSorted()).toStrictEqual(
    [
      "apply:agents",
      ...SYSTEMS.filter((name) => name !== "apply:linux").toSorted(),
    ].toSorted(),
  );
});
