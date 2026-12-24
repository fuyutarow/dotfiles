import { exists } from "@dotfiles/shared/src/files.ts";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { resolve, join } from "node:path";
import {
  assess,
  loadStorageHeadroom,
  measureStorage,
  type StorageMeasurement,
} from "@dotfiles/shared/src/storage-headroom.ts";
import type { Headroom } from "#src/model.ts";

export async function readHeadroom(
  options: { measure?: (path: string) => StorageMeasurement | null } = {},
): Promise<Headroom> {
  const loaded = loadStorageHeadroom(
    join(REPO_ROOT, "agents/hooks/storage-headroom.toml"),
  );
  const drives: Headroom["drives"] = [];
  for (const drive of loaded.drives) {
    const path = resolve(drive.path);
    if (options.measure === undefined && !(await exists(path))) continue;
    const measurement = (options.measure ?? measureStorage)(path);
    if (measurement !== null)
      drives.push({
        label: drive.label,
        path,
        ...measurement,
        ...assess(drive, measurement),
      });
  }
  return { drives };
}
