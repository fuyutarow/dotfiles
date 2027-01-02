# Changelog

## 2.7.2 — 2027-01-02

- rr absent no longer reports an absence when git, rg or ccc failed, was too slow or gave no readable answer; it ends with 3 and the reason

## 2.7.1 — 2027-01-01

- The ccc engine is uv's own script, not a ccc-backend link beside the public command; ccc on PATH is a bin of this repository

## 2.7.0 — 2027-01-01

- rr about answers for a folder that the index leaves out, by the words of the question, in place of refusing

## 2.6.0 — 2027-01-01

- rr about also searches what was published after the index, by the words of the question, and shows it in the same answer

## 2.5.1 — 2027-01-01

- An index that is behind says until when rr about finds by meaning, and names rr regex and rr files for what came later

## 2.5.0 — 2026-12-29

- rr absent says UNVERIFIED and exits 3 on an index that is behind, also when it found something near

## 2.4.0 — 2026-12-29

- The age of an index counts what is published and not in it; an index of a shared checkout that nobody moved is no longer called up to date

## 2.3.0 — 2026-12-24

- rr absent, and rr about with --path, tell which files the index leaves out; a place left out altogether is NOT_INDEXED (exit 3).

## 2.2.1 — 2026-12-24

- A question that meets the engine's own restart is asked once more instead of failing.

## 2.2.0 — 2026-12-24

- The search hook refuses a search from a folder down in a registered repository; reading named files and filtering output passes

## 2.1.0 — 2026-12-24

- The research-record-v1 Markdown view exporter (views/research-record-v1.ts) is removed

## 2.0.0 — 2026-12-24

- rr is a thin door to rg and ccc: an index of any age answers and tells its age, updates are never refused, exists lists instead of judging

## 1.17.2 — 2026-12-24

- When a rebuild is refused, about and absent answer from the complete older index, marked with its commit, date and changed files, and the refusal names the limit, the largest folders and the settings.yml exclude instead of blaming an arbitrary file.

## 1.17.1 — 2026-12-23

- The local reranker finds its GPU partition module again; it named a folder that had moved

## 1.17.0 — 2026-12-23

- rr index --plan charges the included files whose content the last completed build did not hold, read from a manifest that build writes beside the watermark; the git diff, dirty-path list and .gitignore rules are gone, so the first plan after upgrading is one full charge. Failures are tagged errors, and a refusal ends through the exit code instead of process.exit

## 1.16.0 — 2026-12-23

- A legacy watermark with an untracked settings.yml recovers the hashed file by removing up to 3 appended exclude lines until the digest matches, so an exclude-only change is charged incrementally
- rr index admits a build by est_chunks alone: the seconds estimate, rate history and in-build max_seconds stop are removed, because a ccc build cannot be cancelled and the estimate overran (229 s planned, >600 s actual). Old rr.toml keys max_seconds/est_chunks_per_second are ignored.
- rr index charges a .gitignore or exclude/max_file_size change as the newly visible files only (read from ccc's vec0 auxiliary table), not a full rebuild; an embedder change stays a full rebuild
- rr index creates a root's DB directory before taking the request lock, so the first index of a never-indexed root no longer fails with ENOENT
- rr index keeps a run that exits 0 after HEAD moved as stale, not failed, so status stops showing failed for a successful run and the next freshness check requests the catch-up

## 1.15.10 — 2026-12-11

- The ccc-index comment points at the archived location of commanding-research-fleets.

## 1.15.9 — 2026-12-11

- A denied stdin grep names the actual rule: one filter right after one producer, not inside a loop or subshell
- The search hook allows grep over one named file and names the one-filter rule when it denies a second grep stage

## 1.15.8 — 2026-12-04

- rr index certifies a scan when 'ccc index' exits 0 instead of waiting for the daemon to go idle, which never happened while commits kept queueing builds and left every finished build without a watermark.

## 1.15.7 — 2026-12-04

- A semantic route answers from an index up to 50 commits behind HEAD (REPO_RETRIEVE_LAG_SERVE_COMMITS) as status=lagging, naming its commit and the indexed paths changed since, instead of NO_INDEX; a daemon status read that times out is reported as busy, not unavailable.

## 1.15.6 — 2026-12-03

- A search-route denial names each denied segment with its alternative (Read for a known file, rr files for an enumeration) and leaves the segments that passed unblamed.

## 1.15.5 — 2026-12-02

- One data file over 64 KiB no longer refuses the index plan; it is indexed with a PLAN WARNINGS line, and the aggregate data limits still refuse a dump.

## 1.15.4 — 2026-11-27

- Paths follow the repository's move of topic directories under config/ (for example config/cocoindex, config/zsh).

## 1.15.3 — 2026-11-26

- A semantic search with --project naming a registered root or a jj workspace of one resolves like the same search without the flag (a workspace answers from its backing repo index); it is no longer refused as an unknown root or because the daemon has nothing loaded.

## 1.15.2 — 2026-11-26

- A semantic search on a stale index names why the last reindex at this HEAD failed (the PLAN REFUSED file and limit) and answers without waiting for a reindex that cannot certify it; rr output takes the same stdin-only stages (grep -c, cut, sort, wc) as any other producer.

## 1.15.1 — 2026-11-25

- A call that waits for the reindex no longer gives up 2 s after it finishes, and no longer fails its daemon status read with a 1 ms timeout after waiting longer than 9 s.

## 1.15.0 — 2026-11-25

- A stale index is caught up instead of refused: about, absent, shape and exists start or join the admitted reindex and wait for it (REPO_RETRIEVE_CATCH_UP_MS, default 180 s), then answer from the index it certifies; NO_INDEX remains when it cannot catch up
- Error handling uses better-result instead of neverthrow
- rr index --init registers an unregistered root (ccc's init only: no daemon, no indexing), so an agent can follow the first-registration procedure; raw ccc init stays denied

## 1.14.1 — 2026-11-14

- data share is judged on the corpus, not the incremental delta

## 1.14.0 — 2026-11-11

- about with a path uses exact KNN with adaptive over-fetch and an rr-side path filter, falling back to the full scan

## 1.13.2 — 2026-11-11

- `--path .` searches the whole project and glob metacharacters in names are escaped

## 1.13.1 — 2026-11-11

- bound a timed-out search child's whole process tree (ccc wrapper + backend) so rr returns at its deadline instead of waiting on the backend's stdout

## 1.13.0 — 2026-11-09

- Refuse semantic searches when in-scope changes make the index stale.

## 1.12.8 — 2026-11-09

- index plan: pass the planner's limits document on stdin so a large changed-path list no longer hits E2BIG

## 1.12.7 — 2026-11-09

- Label bounded stale semantic search results with their commit and file gap.

## 1.12.6 — 2026-11-09

- Bound auto-reindex receipts to the newest AUTO_REINDEX_RECEIPT_RETENTION files per DB directory

## 1.12.5 — 2026-11-09

- Report status relation to recorded origin alpha.

## 1.12.4 — 2026-11-09

- Record detached index worker outcomes in request status.

## 1.12.3 — 2026-11-09

- Record detached auto-reindex outcomes in project DB receipts.

## 1.12.2 — 2026-11-09

- Index definition catalogs through the admitted root backend and preserve failed refreshes.

## 1.12.1 — 2026-11-05

- Resolve the ccc database mapping from its shared declaration before routing.

## 1.12.0 — 2026-11-05

- rr about, absent and shape accept --lang, passed unchanged to ccc search/grep so ccc's language partition narrows the hits; routes without --lang are unchanged

## 1.11.0 — 2026-11-05

- rr index admission charges an already indexed root for the files ccc will re-embed (memo misses), not a full rebuild; first index, missing/unreadable watermark, changed settings, other ccc or .gitignore stay full rebuilds, and the plan states which it used

## 1.10.0 — 2026-11-05

- A root may exceed the shared index ceilings (max_est_chunks, max_data_share, max_seconds, max_total_bytes) by stating [index] over_ceiling_reason in its rr.toml; an empty reason or none is refused. The [shards] mechanism and shards.ts are removed

## 1.9.1 — 2026-11-05

- Restore ccc's own first-status/search indexing in the managed daemon: the ensure_indexing_started override and its fixtures and tests are removed

## 1.9.0 — 2026-11-05

- A root whose .cocoindex_code/rr.toml declares [shards] is searched across every content-pinned shard copy by rr about/battery; stale, added, corrupted or failed shards are refused instead of reported as success or absence

## 1.8.11 — 2026-11-05

- rr index states plainly that max_seconds expiry stops only the client: after exit 125/124 it samples the daemon and reports BUILD_AFTER_BUDGET/BUILD_AFTER_STALL (still-indexing, idle or unobservable); a disposable-daemon test proves the build continues, remove_project does not cancel it and only a daemon restart does

## 1.8.10 — 2026-11-05

- ccc-db-dir documents cocoindex/db-root as the single declaration of the ccc index DB root

## 1.8.9 — 2026-11-05

- Prevent daemon status and search from implicitly starting an index.

## 1.8.8 — 2026-11-05

- Allow ccc init and index help through the search-route hook.

## 1.8.7 — 2026-11-01

- rr index --status: drop the duplicated head= field, which printed the request's head; current HEAD is current=, the request's is requested=

## 1.8.6 — 2026-11-01

- Index status and idle waits read ccc daemon status through the typed parser and report unknown instead of idle or not-running.

## 1.8.5 — 2026-11-01

- Read ccc daemon status through one typed parser; unrecognized output is reported as unknown, never as idle or zero roots.

## 1.8.4 — 2026-11-01

- Let a single lexical grep/rg through, naming the degradation, when the rr router is unusable.

## 1.8.3 — 2026-11-01

- Treat an empty ccc daemon as degraded: lexical --project resolves registered roots without it and rr roots no longer dies.

## 1.8.2 — 2026-11-01

- Allow external search operands resolved from shell-local paths.

## 1.8.1 — 2026-11-01

- Allow grep filters over the stdout of PATH-prefixed commands and script runtimes.

## 1.8.0 — 2026-10-31

- Filter root listings to primary registrations and provide JSON and all modes.

## 1.7.0 — 2026-10-31

- List existing registered roots and refuse missing or unregistered project targets

## 1.6.0 — 2026-10-31

- Enforce shared admission ceilings and refuse over-time index plans

## 1.5.8 — 2026-10-30

- Correct classification of multi-command stream filters and cross-project file reads.

## 1.5.7 — 2026-10-30

- Remove unused candidate pool helper.

## 1.5.6 — 2026-10-29

- Require rr index admission before invoking the preserved ccc backend

## 1.5.5 — 2026-10-29

- Resolve ccc Python through the preserved uv backend

## 1.5.4 — 2026-10-28

- Ignore user ripgrep config for deterministic lexical routes while preserving rr-controlled hidden traversal

## 1.5.3 — 2026-10-26

- Reject unknown index flags before planning or indexing

## 1.5.2 — 2026-10-26

- Report verified no-HEAD indexes in status

## 1.5.1 — 2026-10-25

- Measure full-index throughput from substantial work and prefer comparable host load

## 1.5.0 — 2026-10-25

- Add a read-only research-record-v1 Markdown view exporter

## 1.4.7 — 2026-10-25

- Name the queried project in BUSY results and preserve daemon indexing observations on search timeout.

## 1.4.6 — 2026-10-25

- Keep index --plan read-only and warm the definition catalog only after completed indexing.

## 1.4.5 — 2026-10-25

- Admit sparse UTF-8 control bytes while retaining NUL and dense-control blob protection

## 1.4.4 — 2026-10-25

- Derive aggregate index byte limits from project budgets

## 1.4.3 — 2026-10-25

- Avoid Cartesian exclude-suggestion validation timeouts on new index roots and preserve subprocess failure causes

## 1.4.2 — 2026-10-23

- Generalize benchmark attributions in retrieval docs and comments

## 1.4.1 — 2026-10-22

- Reconcile captured index requests after verified success without clearing newer work, and report request activity truthfully.

## 1.4.0 — 2026-10-22

- Add exact canonical file byte allowances to project index budgets

## 1.3.6 — 2026-10-19

- Refuse effective dump, oversized-file and blob candidates before indexing with bounded admission inspection.

## 1.3.5 — 2026-10-17

- Fix false exit 125 during incremental indexing and name wrapper limits or ccc stderr in the final failure diagnostic.

## 1.3.4 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 1.3.3 — 2026-10-16

- Isolate Git inspection from shared ref writes under router deadlines.

## 1.3.2 — 2026-10-16

- Replace index rate non-null assertions with explicit narrowing

## 1.3.1 — 2026-10-15

- Classify timed-out searches against daemon status so indexing reports BUSY progress and unavailable daemons remain FATAL.

## 1.3.0 — 2026-10-15

- Make index plans actionable with data-only exclude suggestions and measured per-host indexing rates

## 1.2.0 — 2026-10-15

- Plan ccc's matcher scope before indexing and refuse over-budget plans with safe exclude suggestions.

## 1.1.0 — 2026-10-14

- Own hook search classification, project resolution, rewrite generation, and denial guidance through `decideSearchRoute`; reduce the hook to protocol adaptation.

## 1.0.9 — 2026-10-14

- Count startup and preflight checks against the reindex search deadline, reserving time to return BUSY within ten seconds end to end.
- Bound semantic search during daemon reindexing; report BUSY and lexical routes when the search child times out.
- Record the detached index worker PID so BUSY diagnostics can identify it.

## 1.0.8 — 2026-10-14

- Serve completed indexes within the configured staleness bound while detached reindexing runs, and report the watermark, gap, changed files, and reindex status.

## 1.0.7 — 2026-10-14

- Report the detached reindex status command in NO_INDEX output and omit manual registration/reindex repair advice when a reindex was requested.

## 1.0.6 — 2026-10-13

- Start one detached, rate-limited reindex when semantic search finds a stale index; report the stale state and lexical routes available meanwhile.
- Add `rr regex -i` and permit grep/rg filters after jq in non-search output pipelines.

## 1.0.5 — 2026-10-13

- Wait for observable ccc indexing progress instead of timing out on a fixed clock; add detached indexing with persistent status and HEAD-staleness reporting.

## 1.0.4 — 2026-10-13

- Resolve jj workspaces to their registered backing repo for semantic routes, report the index scope, and refuse to build an index from a workspace.

## 1.0.3 — 2026-10-08

- Make semantic NO_INDEX diagnostics identify daemon availability, provide project registration/index recovery, and identify lexical routes that remain available. `about`, `absent`, and `exists` return exit 3 with `verdict=UNVERIFIED` in JSON mode.
- Add repository-scope notes to lexical NO_MATCH results and an outside-repo scratchpad lookup hint for path-like queries.

## 1.0.2 — 2026-10-08

- Use the official TypeSafe API for Jev definition judging.

## 1.0.1 — 2026-10-07

- Directory renamed from tools/rr/; no behavior change.

## 1.0.0 — 2026-10-07

- Moved from `agents/retrieval-control/` into the repo's tools CLI layout (`src/`, `tests/`, `retrieval.toml` beside `package.json`); behavior unchanged.
- `rr --version` / `repo-retrieve --version` print the version of this package.json.
