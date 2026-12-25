// CONFIG for the /quote pair (capture-last-response.ts writes, quote-command.ts reads).
// Single source for the turn-depth cap so the two hooks can never drift out of sync — see
// quote-command.ts's header for why a literal `/quote N > QUOTE_TURNS_MAX` must be rejected
// rather than silently clamped: capture-last-response.ts only ever HAS this many turns to give.
export const QUOTE_TURNS_MAX = 1024;
export const CLIPBOARD_TURN_LIMIT = 50;
