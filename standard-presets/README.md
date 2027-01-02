# Standard presets

What several repositories have alike: the tasks that record, check and publish, the TypeScript lint level and the compiler options. It stands
here once. A repository names one commit of dotfiles in its `mise.toml`, and mise fetches these files from there:

```toml
[settings]
experimental = true
activate_aggressive = true
lockfile_platforms = ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"]

[tools]
bun = "1.5.0"
jj = "0.48.0"

[task_config]
includes = [
  "git::https://github.com/fuyutarow/dotfiles.git//standard-presets/for-typescript?ref=<commit id>",
]
```

A repository without TypeScript names `publishing/tasks.toml` in place of `for-typescript`.

## What this promises a repository

- **It changes only when it says so.** A commit id names one content for ever. `mise run up` names the newest dotfiles, with the Bun and jj that
  it brings, and `mise run check` judges it there; a fault here reaches no repository that has not taken it.
- **It needs no checkout of dotfiles, no sign-in and no personal setting.** dotfiles is public. mise fetches once for each commit and machine;
  only that first time needs the network, like the first Bun, jj and npm packages.
- **No gate is weakened in silence.** `push` and `check` refuse, before any task runs: a branch in place of the commit, a second version, a
  gate that was replaced without a reason, another value for what every repository has alike, a tool or skill that is not locked, and a
  shared file that is gone from the cache of mise. mise deletes there what nobody read for 30 days; `mise cache clear` brings it back.
- **No check waits for an agent skill.** `setup` installs the tools first; a skill of `[skills]` that cannot be fetched is told and stops nothing.

What it does not promise: a fresh machine cannot fetch these tasks when dotfiles is gone from GitHub. To make a repository outlive it, commit
the folder `standard-presets/` with `publishing`, `typescript` and `for-typescript`, write `includes = ["standard-presets/for-typescript"]`, and
make `.oxlint` a link to `standard-presets/typescript`. Name the folder in the ignore lists of `.oxlintrc.json`, `bunfig.toml` and `knip.jsonc`,
for it is linted here. dotfiles reads its own tasks in that way.

mise calls task files from Git experimental: without `experimental = true` it leaves all of them out with a warning. If it ever drops them, the
folder above is the way that stays.

The values above stand in each `mise.toml` because mise takes `[settings]` from no included file, and because the tools would otherwise be
missing wherever dotfiles cannot be reached. `publishing/tools.toml` is their source.

`mise run pull` in dotfiles names every repository in `~/Workspace` that is behind (`mise run preset -- stale`).

## Start a repository

```sh
mise run preset -- list
mise run preset -- apply typescript --to <directory>   # or julia, python, rust, latex
cd <directory> && jj git init --colocate && mise trust && mise lock && mise run setup
```

`apply` writes the starting files that are not there yet; all of them belong to the repository from then on. A `"*"` in a template becomes the
version that dotfiles itself runs. `push` also needs a remote named `origin`; the first push makes its `alpha`.

## From copies to a commit

Until 2026-12-30 each repository held copies: `.publishing/`, `.oxlint/`, `.config/mise/` and `.mise/`. They need nothing from here and go on
working, but they get no change any more. To follow dotfiles again, in that repository:

1. Delete the four folders. Keep what is its own in `.mise/` and `.config/mise/`.
2. Write the lines above into `mise.toml`, with the commit that `git ls-remote https://github.com/fuyutarow/dotfiles.git alpha` prints. Delete the
   old `includes` of the copies, and `[skills]` that only came with them.
3. Add `/.oxlint` to `.gitignore`. Let `tsconfig.json` extend `./.oxlint/tsconfig.json` and hold only what differs.
4. Run `mise lock`, `mise run setup` and `mise run check`.

A repository that already names a commit from 2026-12-30 has no `up:shared` yet: write the newest commit and `experimental = true` once by hand.

The first `mise run pull` that brings this into a checkout with copies may end with "task not found: setup". The rebase is done by then; run it
once more.

## The shared tasks

`commit`, `pull`, `push`, `check`, `lint`, `setup` and `gc` for a jj repository whose `alpha` several sessions share; with `for-typescript` also
`fmt`, `fix`, `test`, `up` and the parts of `lint`. A repository writes only what is its own:

```toml
[tasks]
"lint:data" = "bun tools/check-data.ts"   # every lint:<name> is part of lint, and so of push and check
```

- What a repository leaves out is in `ignorePatterns` of `.oxlintrc.json`, `[fmt] ignorePatterns` of `bunfig.toml` and `knip.jsonc`. Knip
  finds the programs in the tasks of `mise.toml`, so name no `tools/*.ts` as an entry; it does not read included files, so
  name `**/*.test.ts`, and write the repository's own tasks in `mise.toml` itself. Before you
  delete a program that it reports, ask whether a person starts it by hand: then it needs a task.
- `lint:<a>:<b>` is not part of `lint`. Formatters of other languages: `lint:fmt-rust` to verify, `fmt = { depends = ["fmt:rust"] }` to
  write, which mise joins with the shared `fmt`.
- A gate (`commit`, `push`, `check`, `lint`, `fmt:check` and their parts) that the repository replaces needs a line in the same file:
  `# replaces <task> -- <reason>`. A task with only `depends` in `mise.toml` adds to the shared one, and what it adds starts first. So what only
  `check` runs is added to `test`: `test = { depends = ["floor"] }`. `commit`, `pull`, `push`, `check` and the two that install first,
  `push:check` and `check:parts`, may not be added to (`mise-contract`).
- With `includes` mise no longer reads `mise-tasks`, `.mise/tasks` or `mise/tasks` by itself: list the ones the repository uses.

- The shared `fmt` and `lint` leave out `.agents`. Before the first `mise run fmt`, add other records that stay as they were
  written, such as evidence, to `ignorePatterns`.
- `commit` and `push` refuse a session in the shared checkout and name the commands that move its files to a workspace of its own. The
  owner publishes from there whatever it holds. A session whose environment names no session counts as the owner.
- A README begins with the shared way to start, and `lint:start` prints it when it does not. It installs mise when that is missing,
  fetches the repository and runs `bootstrap`, which makes the clone a jj repository that follows `alpha` and runs `setup`. What a
  machine needs stands in `[tools]` and `setup`, nowhere else. Before
  the block of a private repository stands: "Private: set the machine up with [dotfiles](https://github.com/fuyutarow/dotfiles) and run
  `gh auth login` first." dotfiles brings gh and lets git ask it, so nothing else is needed. In a
  clone made by hand, `commit`, `push` and `pull` say what is missing.
- `lint:lock` refuses a tool or a skill that is declared and not locked. `push` and `check` ask it before any task, because an install
  writes what is missing into `mise.lock`. In a CI, where nobody has settings of their own, use `mise install --locked`; on a person's
  machine that flag also asks for a lock of their own skills, and refuses a sound repository.
- `push:publish <commit id>`, if there is one, moves the remote `alpha` in place of `jj git push`, for a repository where another program
  must admit the commit. `push` then asks the remote whether the commit is there, whatever the task said, and starts again when
  someone came first.
- `[vars] push_leaves_out = "<top folder> ..."` in `mise.toml` keeps folders out of the checkout that a push checks, for many files that
  something else judges. No check of the push sees them, `lint` and `fmt:check` included; `check` still does.
- `[vars] push_requires = "check"` lets only a content leave that the whole `check` has passed. `push` runs it in the checkout that leaves,
  releases included, unless it is recorded. For a repository whose `alpha` others take at once; the push then takes as long as the check.
- One whole `check` runs on a machine at a time, whether `check` or `push` started it: another says whose check it waits for, and after
  the wait does not run a content that passed meanwhile. `push:check`, `lint` and `test` alone do not wait.
- `push:release`, if there is one, changes files such as versions in the tree that leaves and prints the title of their commit.
- Under `check` a test file that failed runs once more, alone, after the rest of its suite (`publishing/suite.ts`). Failing again
  refuses the content; passing does not, and the record names the failed tests, which `require` prints. A run that was killed, crashed a
  worker, wrote no report or failed in more than 10 files gets no second try. A test task of your own asks for it by starting `suite.ts`.
- A deploy starts with `mise run check:passed -- <revision>`, which refuses a content that `check` has not passed.

## Several languages in one repository

Apply one preset, then merge the other language's tasks into its `mise.toml` by hand.
Name the parts by language (`fmt:julia`, `fmt:rust`) and let `fmt`, `fmt:check`, `lint`, `test` and `up`
depend on them. A manifest below the root needs its path in each command
(`cargo fmt --manifest-path harness/Cargo.toml --all`). For TeX, take the `latex:*` tasks of the `latex` preset and add
`latex:check` to what `test` depends on.

## TypeScript

- `house.oxlintrc.json`: the lint level. A rule is in it when the failure it prevents fits in one sentence.
- `.oxlintrc.json`: the repository's differences, each with its reason.
- `tsconfig.json`: what differs from the shared compiler options.
- `.oxlint`: a link that a task makes to the shared files of the commit. Git ignores it.

`bun lint` reads these files from Bun 1.5.0 on. Which rules apply is decided with the
`configuring-typescript-projects` skill.
