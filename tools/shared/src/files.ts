import { access, lstat } from "node:fs/promises";

/** Whether a path leads to something; a link to nothing does not. */
export const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** Whether there is an entry at the path itself, a link to nothing included. */
export const entryExists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );
