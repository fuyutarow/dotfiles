import { unlink } from "node:fs/promises";

/**
 * For what is only shown, guessed or tried in turn: `otherwise` when the look fails, whatever the reason. The same place is
 * looked at again at the next refresh or the next candidate, and nothing is deleted, passed or allowed by the answer. Where
 * something is, the failure has to reach the caller as a Result.
 */
export const peek = <T, V>(look: Promise<T>, otherwise: V): Promise<T | V> =>
  look.catch(() => otherwise);

/** Removes our own temporary file. One that stays costs its few bytes, and the failure that left it is already reported. */
export const discard = (path: string): Promise<void> =>
  peek(unlink(path), undefined);
