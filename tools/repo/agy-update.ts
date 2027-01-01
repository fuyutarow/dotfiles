// `mise run up:antigravity`: raises agy, the command of Antigravity. On macOS Homebrew installed it, and up:packages raises it.
import { ending } from "@dotfiles/shared/src/program.ts";

const UPDATE_MS_MAX = 540_000;

if (process.platform === "darwin")
  process.stdout.write("agy: Homebrew raises it on macOS (up:packages)\n");
else {
  const { code, stdout, stderr } = await ending(["agy", "update"], {
    timeoutMs: UPDATE_MS_MAX,
  });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
