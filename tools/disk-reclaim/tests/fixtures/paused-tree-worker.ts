// The real tree-scan worker, held right after its first progress message until the test has
// written `<scanned root>.gone`. The walk then cannot end before the test has changed the tree.
import "#src/targets/tree-scan-worker.ts";
import { existsSync } from "node:fs";

declare const self: Worker;

let gone = "";
// Added after the real listener; it runs before the walk's first await resolves.
self.addEventListener("message", (event: MessageEvent<{ path: string }>) => {
  gone = `${event.data.path}.gone`;
});

const post = self.postMessage.bind(self);
let held = false;
self.postMessage = (message: { kind: string }) => {
  post(message, []);
  if (held || message.kind !== "progress") return;
  held = true;
  // Blocking is the point. The scan's own stall limit ends it if the file never appears.
  while (!existsSync(gone)) Bun.sleepSync(5);
};
