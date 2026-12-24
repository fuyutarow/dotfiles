import {
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Result } from "@dotfiles/shared/src/result.ts";
import { exists, fileFailure } from "@dotfiles/shared/src/files.ts";

export const CCC_UNIT = "ccc-daemon.service";
export type SystemctlResult = { code: number; out: string };
export type Systemctl = (args: string[]) => Promise<SystemctlResult>;

export async function systemctl(args: string[]): Promise<SystemctlResult> {
  const child = Bun.spawn(["systemctl", "--user", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { code, out: `${out}${err}`.trim() };
}

/** Null when nothing is there; an entry that cannot be inspected is an Error, so it is not overwritten. */
async function lstatOrNull(path: string) {
  const found = await Result.tryPromise({
    try: () => lstat(path),
    catch: fileFailure(path),
  });
  if (found.isOk()) return found.value;
  return found.error._tag === "FileAbsent"
    ? null
    : new Error(`cannot inspect ${path}: ${found.error.message}`);
}

export async function deployCccDaemon(
  ctx: { home: string; dotfiles: string; os: string; mode: string },
  run: Systemctl = systemctl,
  available?: boolean,
): Promise<Error | undefined> {
  if (ctx.os === "mac" || ctx.mode === "check") return undefined;
  const systemdAvailable =
    available ??
    (Bun.which("systemctl") !== null && (await exists("/run/systemd/system")));
  if (!systemdAvailable) {
    process.stdout.write("skip: ccc-daemon (no systemd on this host)\n");
    return undefined;
  }
  const source = join(ctx.dotfiles, "config/cocoindex/ccc-daemon.service.wsl");
  const unit = join(ctx.home, ".config/systemd/user", CCC_UNIT);
  const wanted = await readFile(source, "utf8");
  const st = await lstatOrNull(unit);
  if (st instanceof Error) return st;
  const unitIsSymlink = st?.isSymbolicLink() === true;
  if (unitIsSymlink) {
    if ((await readlink(unit)) !== source)
      return new Error(
        `${unit} is a foreign symlink; inspect it before mise run link:dots`,
      );
  } else if (st !== null && !st.isFile()) {
    return new Error(`${unit} is not a regular file`);
  }
  if (
    unitIsSymlink ||
    !(await exists(unit)) ||
    (await readFile(unit, "utf8")) !== wanted
  ) {
    await mkdir(dirname(unit), { recursive: true });
    const temporary = `${unit}.deploy-${process.pid}`;
    await writeFile(temporary, wanted, { mode: 0o644 });
    await rename(temporary, unit);
  }
  // Old enables may have linked the .wsl source directly. Remove only that repo-owned edge so
  // enable can replace it with an edge to the installed real unit; leave foreign edges alone.
  const edge = join(
    ctx.home,
    ".config/systemd/user/default.target.wants",
    CCC_UNIT,
  );
  const edgeStat = await lstatOrNull(edge);
  if (edgeStat instanceof Error) return edgeStat;
  const edgeIsSymlink = edgeStat?.isSymbolicLink() === true;
  const edgeExists = edgeIsSymlink && (await exists(edge));
  if (edgeExists) {
    const edgeTarget = await realpath(edge);
    const sourceTarget = await realpath(source);
    if (edgeTarget === sourceTarget) await unlink(edge);
  }
  for (const args of [["daemon-reload"], ["enable", CCC_UNIT]]) {
    const r = await run(args);
    if (r.code !== 0)
      return new Error(
        `systemctl --user ${args.join(" ")} failed: ${r.out}; repair: mise run link:dots`,
      );
  }
  process.stdout.write(
    "enabled: ccc-daemon (activation preserved; start explicitly with systemctl --user start ccc-daemon)\n",
  );
  return undefined;
}
