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
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { exists, fileFailure } from "@dotfiles/shared/src/files.ts";
import {
  hasSystemd,
  systemctl,
  type Ask,
} from "@dotfiles/shared/src/service-manager.ts";

export const CCC_UNIT = "ccc-daemon.service";

/** The unit cannot be installed as declared. Nothing of another owner was changed. */
export class DaemonNotDeployed extends TaggedError("DaemonNotDeployed")<{
  message: string;
}> {}

const refuse = (message: string) =>
  Result.err(new DaemonNotDeployed({ message }));

/** Null when nothing is there; an entry that cannot be inspected is a refusal, so it is not overwritten. */
async function lstatOrNull(path: string) {
  const found = await Result.tryPromise({
    try: () => lstat(path),
    catch: fileFailure(path),
  });
  if (found.isOk()) return Result.ok(found.value);
  return found.error._tag === "FileAbsent"
    ? Result.ok(null)
    : refuse(`cannot inspect ${path}: ${found.error.message}`);
}

export async function deployCccDaemon(
  ctx: { home: string; dotfiles: string; os: string; mode: string },
  ask: Ask = systemctl,
  available?: boolean,
): Promise<Result<void, DaemonNotDeployed>> {
  if (ctx.os === "mac" || ctx.mode === "check") return Result.ok();
  if (!(available ?? (await hasSystemd()))) {
    process.stdout.write("skip: ccc-daemon (no systemd on this host)\n");
    return Result.ok();
  }
  const source = join(ctx.dotfiles, "config/cocoindex/ccc-daemon.service.wsl");
  const unit = join(ctx.home, ".config/systemd/user", CCC_UNIT);
  const wanted = await readFile(source, "utf8");
  const found = await lstatOrNull(unit);
  if (found.isErr()) return Result.err(found.error);
  const st = found.value;
  const unitIsSymlink = st?.isSymbolicLink() === true;
  if (unitIsSymlink) {
    if ((await readlink(unit)) !== source)
      return refuse(
        `${unit} is a foreign symlink; inspect it before mise run link:dots`,
      );
  } else if (st !== null && !st.isFile()) {
    return refuse(`${unit} is not a regular file`);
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
  const edgeFound = await lstatOrNull(edge);
  if (edgeFound.isErr()) return Result.err(edgeFound.error);
  const edgeIsSymlink = edgeFound.value?.isSymbolicLink() === true;
  const edgeExists = edgeIsSymlink && (await exists(edge));
  if (edgeExists) {
    const edgeTarget = await realpath(edge);
    const sourceTarget = await realpath(source);
    if (edgeTarget === sourceTarget) await unlink(edge);
  }
  for (const args of [["daemon-reload"], ["enable", CCC_UNIT]]) {
    const r = await ask(args);
    if (r.code !== 0)
      return refuse(
        `systemctl --user ${args.join(" ")} failed: ${r.out}; repair: mise run link:dots`,
      );
  }
  process.stdout.write(
    "enabled: ccc-daemon (activation preserved; start explicitly with systemctl --user start ccc-daemon)\n",
  );
  return Result.ok();
}
