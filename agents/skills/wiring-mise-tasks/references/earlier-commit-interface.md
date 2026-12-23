# The earlier commit interface (J1)

Read this only for a repository whose `commit` task still runs `jj-commit.ts`, by its path or as the PATH command `jj-commit`,
or to move that repository to `standard-presets/publishing`. A new repository does not use it. Here the check runs at the
commit; with `publishing` a commit reaches nobody, and `push:check` reads the whole tree that leaves.

Invoke `mise run commit -- -m '<message>' [--push] -- <repo-relative-path>...`.
The wrapper snapshots the working copy before running the task `hook:pre-commit`.
The hook receives:

| Variable               | Value                                                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRECOMMIT_VCS`        | `jj`                                                                                                                                                                                    |
| `PRECOMMIT_PATHS_FILE` | Temporary file outside the checkout: UTF-8 paths separated and terminated by NUL. Explicit arguments after `--` are preserved exactly, including order, duplicates and directory paths. |
| `PRECOMMIT_REV`        | Full commit ID of the snapshotted `@`; immutable even if the worktree changes.                                                                                                          |
| `PRECOMMIT_BASE`       | Full commit ID of `@-`; a single parent is required.                                                                                                                                    |

Consumers enumerate `jj diff --from "$PRECOMMIT_BASE" --to "$PRECOMMIT_REV" --name-only`,
filter the result to the paths file, then read each file with
`jj file show -r "$PRECOMMIT_REV" -- <path>`. Treat file arguments as literal jj filesets
(`root-file:` plus a quoted string) when paths contain fileset metacharacters.
Directory selections match their descendants; explicit filenames are literal, never globs.
Deletions have no content at REV. Include both selected sides of a rename.
For arbitrary filenames, the companion diff template `path ++ "\\0"` avoids newline ambiguity.
Use `--ignore-working-copy` for consumer reads: the fixed revision is the authority.

The consumer owns a copied `tools/jj-precommit.ts`, which implements context validation,
enumeration and snapshot reads.
Collection gates use BASE with selected REV paths overlaid (`jjCandidate`), so unrelated dirty
skills and new files cannot enter the candidate. Read unchanged dependencies from BASE.
In jj mode `fmt:staged` verifies a temporary candidate copy; if formatting would change selected
bytes, it refuses and asks the caller to format and retry. Consumers must not rewrite the
checked files. The wrapper also refuses selected-content or parent drift after a passing hook.

A nonzero hook exit aborts without a commit, bookmark move or push. The paths file lives only
through the hook and is removed on success or failure. `--records` appends resolved finished
`research_record/` paths to any explicit selection; unfinished run directories stay excluded.
After a passing gate, `jj commit` records the literal selection; other dirty paths remain in `@`.
`--push` fetches and pushes with a three-attempt bound. If alpha moves between fetch and push, it
reports the competing commit, rebases the new commit onto `alpha@origin`, and retries; it never
force-pushes or discards the local commit. A conflicted rebase stops with the conflicted paths and
the `jj resolve` recovery command. After a clean rebase, the pre-commit gate reruns only when a
selected path changed; otherwise the script reports that the original selected snapshot remains
valid. Exhausted retries name the push race and competing commit. The installed jj transport may
itself require Git for remote operations.

When `PRECOMMIT_VCS` is unset, a migrating consumer keeps its old Git-index/ tracked-file path.
Mark each fallback `TODO(J1)` and remove it after research project and records store adopt this interface.
Missing or malformed jj variables must fail closed; never silently use the Git fallback.
