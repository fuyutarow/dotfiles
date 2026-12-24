// Windows Codex invokes this through wsl.exe; hook implementations remain in WSL.
import { ending } from "@dotfiles/shared/src/program.ts";
import {
  Result,
  errorMessage,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { obj } from "@dotfiles/hooks/narrow.ts";
import { jsonText } from "@dotfiles/hooks/zod.ts";

class PayloadUnread extends TaggedError("PayloadUnread")<{
  message: string;
}> {}

class CommandUnforwarded extends TaggedError("CommandUnforwarded")<{
  message: string;
}> {}

async function linuxPath(value: string): Promise<string> {
  const { code, stdout } = await ending(["wslpath", "-u", value], {
    timeoutMs: 5_000,
  });
  return code === 0 ? stdout.trim() : value;
}

async function convertNativePaths(
  payload: Record<string, unknown>,
): Promise<void> {
  for (const key of ["cwd", "transcript_path"]) {
    const value = payload[key];
    if (typeof value !== "string" || !/^(?:[a-z]:[\\/]|\\\\)/iu.test(value))
      continue;
    payload[key] = await linuxPath(value);
  }
}

async function main(): Promise<number> {
  const command = Bun.argv[2];
  if (command === undefined) return 2;
  const received = await Result.tryPromise({
    try: () => Bun.stdin.text(),
    catch: (cause) => new PayloadUnread({ message: errorMessage(cause) }),
  });
  if (received.isErr()) return 2;
  const input = received.value;
  const decoded = jsonText.safeParse(input);
  const payload = decoded.success ? { ...obj(decoded.data) } : undefined;
  if (payload !== undefined) await convertNativePaths(payload);
  const cwd = payload?.["cwd"];
  const child = Bun.spawn(["zsh", "-lc", command], {
    ...(typeof cwd === "string" ? { cwd } : {}),
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
    timeout: 60_000,
  });
  const forwarded = payload === undefined ? input : JSON.stringify(payload);
  const forwardedChild = await Result.tryPromise({
    try: async () => {
      await child.stdin.write(new TextEncoder().encode(forwarded));
      await child.stdin.end();
      return child.exited;
    },
    catch: (cause) => new CommandUnforwarded({ message: errorMessage(cause) }),
  });
  return forwardedChild.isOk() ? forwardedChild.value : 2;
}

process.exitCode = await main();
