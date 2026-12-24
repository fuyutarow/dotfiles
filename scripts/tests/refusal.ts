import type { Result } from "@dotfiles/shared/src/result.ts";

/** What a step refused with; undefined when it went through. */
export const refusal = <E>(result: Result<unknown, E>): E | undefined =>
  result.isErr() ? result.error : undefined;
