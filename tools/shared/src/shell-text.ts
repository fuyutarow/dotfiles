import { homedir } from "node:os";
import { join } from "node:path";

/** One word for a POSIX shell, whatever it holds. */
export const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

/** `~` and `~/…` as a shell would read them; other text is unchanged. */
export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}
