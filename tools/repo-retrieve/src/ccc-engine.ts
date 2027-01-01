// `ccc` on PATH is this repository's bin (config/cocoindex/ccc-entry.ts). What needs the engine itself names uv's own script,
// which uv alone writes.
import { join } from "node:path";

export const uvCccScript = (home: string): string =>
  join(home, ".local/share/uv/tools/cocoindex-code/bin/ccc");

/** For every `uv tool` call that writes cocoindex-code: uv links commands into the bin folder of that run, here one off PATH. */
export const uvToolEnv = (home: string) => ({
  ...process.env,
  UV_TOOL_BIN_DIR: join(home, ".local/share/uv/tool-bin"),
});
