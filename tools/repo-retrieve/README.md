# tools/repo-retrieve — `rr` (= `repo-retrieve`)

One door to a repository: `rg` for words, `ccc` for meaning. `rr --help` lists the commands. rr adds only what neither says:

- **How old the index is.** The first line of an answer by meaning names the revision and the date of the index and how many commits and files came
  since, in the shared checkout or in `alpha@origin`. An index of any age answers. A row whose file changed or is gone since it was indexed says so.
- **Finding nothing is not an absence.** `rr absent` with three wordings says `NO_MATCH` only from an index at the present revision; from an older one it
  says `UNVERIFIED`, also when it prints the nearest it has. `rr text` without a match says that the words are not there, no more.
- **What the GPU is asked to do.** One GPU serves all repositories. An update computes what changed, so it is never refused; a first index above 40 MB
  of text is, with its largest folders named.

- **What came after the index.** The same answer searches the files published since by the words of the question (`src/later.ts`), read out of git, so no
  checkout is moved. What is said there in quite other words is not found, which is why `rr absent` stays `UNVERIFIED`. The index itself reads the shared
  checkout: while that lacks published commits, no update brings them in.

rr does not work out what ccc would compute, keeps no plan and judges no answer. CocoIndex records what it has processed; `INDEXED_AT` beside the index
holds the revision an update began at, and that is all rr stores. Why: between 2026-11-03 and 2026-12-24 rr's own predictions left repositories without
search by meaning four times, the last time for five days, while ccc's index was sound.

## Updates

A question answered from an index behind HEAD asks for an update afterwards, at most once in ten minutes, and does not wait: while ccc updates, answers
are slow. `rr index` brings the index up to date at once and waits. ccc goes on when the caller is gone.

| exit | meaning |
|---|---|
| 0, 1 | found, not found |
| 2 | wrong use, or a program that failed |
| 3 | no index, or it cannot tell |
| 75 | ccc did not answer in time, usually because it updates an index: ask again |

## Bringing a new root into retrieval

1. `rr index --init` in the repository. ccc writes `.cocoindex_code/settings.yml`; nothing is indexed.
2. In that file leave out what nobody searches by meaning: machine output, generated copies of other files, archives. `max_file_size` skips single large
   files. Do not leave out what people wrote.
3. `rr index`. When it refuses, it names the largest folders. `--accept-plan` overrides that and is for a person, not an agent: in October 2026 indexes that
   were four fifths machine output held the GPU for hours.

## Where things are

| file | what |
|---|---|
| `src/repo-retrieve.ts` | the commands and what they print |
| `src/ccc.ts` | every call of ccc, the age of an index, updates |
| `src/ccc-engine.ts` | where uv keeps the engine, and the bin folder off PATH for `uv tool` |
| `src/later.ts` | what was published after the index, ranked by words |
| `src/ccc-db-dir.ts` | where ccc keeps an index, from `config/cocoindex/db-root` |
| `src/ccc_first_size.py` | the size of a first index, by ccc's own file matcher |
| `src/search-route.ts` | the decision of the hook that sends searches here |

The daemon belongs to systemd (`config/cocoindex/ccc-daemon.service.wsl`): restart it with `systemctl --user restart ccc-daemon`, never with `ccc daemon restart`.
