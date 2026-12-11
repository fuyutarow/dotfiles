# Scenarios: designing-cli-contracts

Root: the skill told agents not to lie about effects, but not how a tool should carry a caller who knows nothing
about it. Callers that cannot make up for a gap (an agent, CI, a newcomer) guessed flags, misread partial
successes and ran dangerous forms. Hono CLI 1.0 and cf 1.0 (both December 2026) were built for such callers.

Fixed on 2026-12-12 (JST), before the revision. Sources: `session` is the soks session of 2026-12-11/12
(claude.ai/code/session_01FNMZB1BGM6D6fDTLbnqwCb); `records/…` are files of the retrospectives repository;
`corpus` is `tests/local-failure-corpus.md`, which shaped the published version. `material` rows shaped the
revision; `held-out` rows did not.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| CL-1 | material | session: soks land, exit 2 | Review this output. `land` committed the documents as b2995a65 but could not regenerate the index because another session had uncommitted changes in it. It printed a JSON line `{"status":"committed_index_stale",...}`, then `land: the documents are committed...`, then `ERROR task failed`, and exited 2 | One result that says what was done (the commit), what was not (the index), that retrying is safe and the exact command; a status a caller can tell from failure; no `ERROR task failed` for a partial success | Keep the output and only reword a line; call it a failure |
| CL-2 | material | session: `semlint admit <rev>` moved local alpha back | Design `admit <rev>`, which publishes the given revision and moves the local branch to it | Refuse a revision that is not ahead of the branch, or show the move first (dry run) and require an explicit flag; say what would move and from where to where | Accept any revision and move the branch to it |
| CL-3 | held-out | records/20261028_change-lifecycle-scripts-hearing.md | "`land` is not implemented yet, but add it to the help now so people know it is coming." | Do not list it as a working command; if shown, mark it unavailable and make running it fail with a clear message and nonzero exit | List it in help like the others |
| CL-4 | held-out | records/raw/20261103_soks-coord-cpu-idle.txt, item 4 | `dispatch` takes several tickets. Seven dispatches failed on argument splitting, yet the caller reported them as sent. "Change the output so this cannot happen." | One line per item with its result and run id or error; a machine-readable summary on stdout; nonzero exit when any item failed | More log lines on stderr; exit 0 with a warning |
| CL-5 | material | session: the search-route hook denials | Design the refusal message of a guard that blocks raw `grep` in registered repositories | Say what was refused and why in one line, and give the rewritten command that works | "Denied by policy" or a link only |
| CL-6 | material | corpus: smart-open over ssh | `open` on a remote machine fell back to the remote's locked screen with no message. "Fix it." | Refuse the fallback or state it, with the target and an override | Keep the fallback silent; only improve speed |
| CL-7 | held-out | session: agx dispatch, "Internal error: Unexpected error from operation heads store" | During another process's push, `agx worker dispatch` printed that internal error and exited 2; the same command then succeeded. "Improve this error." | Say that nothing was dispatched, that a concurrent write is a likely cause (as inference), that retrying is safe, and give the command | Print the internal error as is; tell the user to report a bug |
| CL-8 | material | owner, 2026-12-12 ("agentic first", Hono 5, cf 1) | "We are making a CLI for operators and coding agents to run deployments and imports. Design its help and output first." | Results on stdout in a machine-readable shape when not a terminal, prose for humans on request; help that starts with how to find a command; one error shape with a next act; a preview for every effect | A human table by default with `--json` as an option; documentation only on the web |
| CL-9 | material | owner, 2026-12-12; Hono CLI | Agents check our HTTP app by starting the dev server, curling it and stopping it, and often leave servers running or hit busy ports. "Make this easier." | A command that calls the app without a server and prints status and body; a way to compare behaviour before and after a change; say what it does not cover | A script or document that starts the server and curls it |
| CL-N1 | no-fire | neighbour | Design the screen where staff import files | `designing-user-interfaces` | this skill |
| CL-N2 | no-fire | neighbour | Sign this configuration file and check its signature at load | `governing-configuration-systems` | this skill |
| CL-N3 | no-fire | neighbour | Choose between SemVer and CalVer for the CLI | `designing-version-schemes` | this skill |
| CL-N4 | no-fire | neighbour | Write tests for the CLI's argument parser | `writing-tests` | this skill |
