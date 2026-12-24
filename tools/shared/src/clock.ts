/** WSL sets its clock back by seconds while it runs: 2.5 s within one measured minute (R99, 2026-12-24). */
const CLOCK_STEP_MS_MAX = 5_000;

/**
 * How long ago `at` was. A time just ahead of now was taken before the clock was set back, so its age is 0; one further ahead
 * has no age, and nothing may take it for fresh.
 */
export const ageMs = (at: number, now: number): number | undefined =>
  at - now > CLOCK_STEP_MS_MAX ? undefined : Math.max(0, now - at);

/** Whether `at` is at most `limitMs` ago. */
export const isWithin = (at: number, now: number, limitMs: number): boolean =>
  (ageMs(at, now) ?? Number.POSITIVE_INFINITY) <= limitMs;
