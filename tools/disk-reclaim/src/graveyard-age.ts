import { fileFailure } from "@dotfiles/shared/src/files.ts";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import {
  type CollectionPolicyUnusable,
  loadCollectionPolicy,
} from "#src/policy.ts";

const GIB = 1024 ** 3;

export type GraveyardAgePolicy = {
  minimumAgeMinutes: number;
  undoWindowMinutes: number;
};

/** The graveyard's expiry and undo ages cannot be resolved, so no graveyard entry is judged by age. */
export class GraveyardAgePolicyRefused extends TaggedError(
  "GraveyardAgePolicyRefused",
)<{ message: string }> {}

async function filesystemAvailableBytes(
  path: string,
): Promise<Result<number, GraveyardAgePolicyRefused>> {
  let probePath = path;
  for (;;) {
    const currentPath = probePath;
    const measured = await Result.tryPromise({
      try: () => statfs(currentPath),
      catch: fileFailure(currentPath),
    });
    if (measured.isOk())
      return Result.ok(measured.value.bavail * measured.value.bsize);
    if (measured.error._tag !== "FileAbsent")
      return Result.err(
        new GraveyardAgePolicyRefused({
          message: measured.error.message,
        }),
      );
    const parent = dirname(probePath);
    if (parent === probePath)
      return Result.err(
        new GraveyardAgePolicyRefused({
          message: measured.error.message,
        }),
      );
    probePath = parent;
  }
}

/** Resolve expiry and undo ages from the declared policy and the graveyard filesystem. */
export async function loadGraveyardAgePolicy(
  graveyardPath: string,
  options?: {
    availableBytes?: (path: string) => number | Promise<number>;
    policyPath?: string;
  },
): Promise<
  Result<
    GraveyardAgePolicy,
    CollectionPolicyUnusable | GraveyardAgePolicyRefused
  >
> {
  const loaded = await loadCollectionPolicy(options?.policyPath);
  if (loaded.isErr()) return Result.err(loaded.error);

  const probe = options?.availableBytes;
  const available =
    probe === undefined
      ? await filesystemAvailableBytes(graveyardPath)
      : await Result.tryPromise({
          try: () => Promise.resolve().then(() => probe(graveyardPath)),
          catch: (e: unknown) =>
            new GraveyardAgePolicyRefused({ message: errorMessage(e) }),
        });
  if (available.isErr()) return Result.err(available.error);
  const availableBytes = available.value;
  if (!Number.isFinite(availableBytes) || availableBytes < 0)
    return Result.err(
      new GraveyardAgePolicyRefused({
        message: "graveyard available-bytes probe returned an invalid value",
      }),
    );

  const minimumAgeMinutes = loaded.value.graveyardMinAgeMinutesAt(
    availableBytes / GIB,
  );
  if (minimumAgeMinutes < loaded.value.undoWindowMinutes)
    return Result.err(
      new GraveyardAgePolicyRefused({
        message: "graveyard minimum age must not undercut its undo window",
      }),
    );

  return Result.ok({
    minimumAgeMinutes,
    undoWindowMinutes: loaded.value.undoWindowMinutes,
  });
}
