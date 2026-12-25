# Tasks started by a git hook

Read this when a hook calls `mise run`, or when `fmt:staged` refuses. The shape of the hook (a shim that runs `hook:<event>`) is in
`wiring-repositories` (HOOK-1). Measured 2026-09-22 with mise 2026.9.12, and on the dates in the table.

| Fact | Consequence | Measured |
|---|---|---|
| `mise run a b` passes `b` as an argument to `a`; only `:::` starts a second task | a hook written `mise run fmt:check lint` never lints and exits 0 | only `fmt:*:check` ran |
| `raw = true` connects the task to the caller's stdin | the only way the ref list of git's pre-push reaches the check | a raw task running `cat` echoed the piped ref line |
| A whole-tree `fmt:check` in the commit gate reads the unfinished work of every session in that checkout | any of them refuses everybody's commit | 2026-09-25: 4 blocks across about 20 sessions, 10 to 20 minutes each |
| Adding a whole partially staged file again commits its unstaged hunks | `fmt:staged` refuses such a file untouched | 2026-09-22 |
| `git commit -- <paths>` runs the hook against a temporary index (`GIT_INDEX_FILE`) | stage again from the hook's own environment | `tests/fmt-staged.test.ts` |
| A bare `rustfmt` parses as edition 2015 and follows `mod` children beyond the files it is given | pass `--edition`; `fmt:staged` fails when it changed a file outside the staged set | rustfmt 1.9.0 |

Under `PRECOMMIT_VCS=jj`, `fmt:staged` changes nothing: it verifies the selected bytes in a temporary copy and asks the caller to format
([the earlier commit interface](earlier-commit-interface.md)). `hook:<event>` repeats git's own hook name, hyphen included.
