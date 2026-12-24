// Shared plumbing for Claude Code hooks (bun runtime; node:-APIs only, zero npm deps —
// hooks must never trigger bun's auto-install at hook time). The zero-dep rule overrides
// the house zod-for-narrowing preference: payload/transcript shapes are hand-narrowed at
// the JSON boundary and kept loose (`any`) on purpose.
//
// Hook protocol reminders (see the archived harness contract and local hook declarations):
//   - stdin = event JSON
//   - PreToolUse decision = exit 0 + JSON on stdout (decidePre)
//   - Stop guard block    = top-level { decision: "block", reason } JSON on stdout. Existing
//     guards may use exit 2 + stderr, but new guards should return the structured decision.

// The protocol primitives are vendor-neutral and live with the portable hooks; re-exported so
// Claude-only hooks keep importing everything from ./lib.ts.
export {
  decidePre,
  findExe,
  readStdinJson,
  readBoundedStdinJson,
  hookJson,
  hookStderr,
} from "@dotfiles/hooks/lib.ts";
