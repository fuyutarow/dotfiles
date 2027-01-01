// The receiver's rate limit as a function of the time it is told: the caller owns the clock, so the
// rule is tested without waiting. Time spent FULL earns nothing, so a long quiet spell cannot be
// cashed in as more than `burst` opens.
export function tokenBucket(
  burst: number,
  refillMs: number,
  start: number,
): (now: number) => boolean {
  let tokens = burst;
  let stamp = start;
  return (now) => {
    const earned = Math.floor((now - stamp) / refillMs);
    if (earned > 0) {
      tokens = Math.min(burst, tokens + earned);
      stamp = tokens >= burst ? now : stamp + earned * refillMs;
    }
    if (tokens >= burst) stamp = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}
