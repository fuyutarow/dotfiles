// `mise run up:antigravity`: raises agy, the command of Antigravity. On macOS Homebrew installed it, and up:packages raises it.
import { ending } from "@dotfiles/shared/src/program.ts";

const UPDATE_MS_MAX = 540_000;

export async function raiseAgy(
  platform: string,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  if (platform === "darwin") {
    process.stdout.write("agy: Homebrew raises it on macOS (up:packages)\n");
    return 0;
  }
  const { code, stdout, stderr } = await ending(["agy", "update"], {
    timeoutMs: UPDATE_MS_MAX,
    env,
  });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  return code;
}

if (import.meta.main) process.exitCode = await raiseAgy(process.platform);
