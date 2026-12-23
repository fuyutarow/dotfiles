import { expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";

// Python resolves the shared GPU partition from a folder it is told; no type or lint sees it when that folder moves. The
// reranker named one that was gone and could not have started (found 2026-12-23).
test.each([
  "tools/repo-retrieve/src/rerank_server.py",
  "config/cocoindex/ccc-daemon-launch.py",
])("%s finds gpu_partition where it says", async (program) => {
  const source = await Bun.file(join(REPO_ROOT, program)).text();
  const [, folders = ""] =
    source.match(
      /sys\.path\.insert\(0, str\([^"]*((?:"[\w-]+"(?: \/ )?)+)\)\)/u,
    ) ?? [];
  const folder = [...folders.matchAll(/"([\w-]+)"/gu)].map(([, name]) => name);
  expect(folder.length).toBeGreaterThan(0);
  const module = Bun.file([REPO_ROOT, ...folder, "gpu_partition.py"].join("/"));
  expect(await module.exists()).toBe(true);
});
