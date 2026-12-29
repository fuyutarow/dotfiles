# Standard presets

Configuration that other repositories share, one directory per language.

```sh
mise run preset -- list
mise run preset -- apply typescript --to ~/Workspace/example   # writes; the repository's own files are kept
mise run preset -- diff typescript --to ~/Workspace/example    # exit 1 when its copy differs from here
```

`<language>/preset.toml` names each file and where it goes. A file with `createOnly = true` is a starting point: it is written
by the first `apply` and belongs to the repository afterwards, also when it moves or removes it. A `"*"` in a template's
`package.json` becomes the version dotfiles itself runs. Every other file belongs here; `apply` overwrites it. `checksums` names the
file where `apply` records the SHA-256 of the files that belong here, so a repository can refuse an edited copy on a fresh
clone, without this checkout:

```sh
bun .publishing/publish.ts sums .oxlint/SHA256SUMS
```

`apply` also brings every other copy that the repository holds to the present version: they rely on each other.

After a change to a preset, `mise run pull` in dotfiles names every repository in `~/Workspace` whose copy is old
(`mise run preset -- stale`, which exits with 1 when there is one). Tell its owner; whoever works there applies it, and that repository's checks judge the change.

## Without copies

A repository can name the shared tasks by a commit of dotfiles and hold none of the files below. mise fetches them once and keeps them;
only that first time needs the network. agx uses this form since 2026-12-30; the others hold copies until it has shown itself there.

```toml
[task_config]
includes = ["git::https://github.com/fuyutarow/dotfiles.git//standard-presets/for-typescript?ref=<commit id>"]
```

- It is one line, so the parts cannot be of two versions. A repository without TypeScript names `publishing/tasks.toml` in place of
  `for-typescript`.
- `.oxlint` is a link that a task makes, and `/.oxlint` stands in `.gitignore`. `.oxlintrc.json` extends `./.oxlint/house.oxlintrc.json` as with a
  copy, `tsconfig.json` extends `./.oxlint/tsconfig.json`.
- Bun, jj, the platforms of the locks and the shared agent skill stand in the repository's own `mise.toml`, and in its one `mise.lock`.
  `push` and `check` refuse another value, and say which it must be. They also refuse a branch in place of the commit, a second version
  and a copy that was left.
- The first `mise run pull` that brings this form into a checkout with copies may end with "task not found: setup". The rebase is done by
  then; run it once more.
- `mise run preset -- raise --to <repository>` names the published version; `stale` tells who is behind.

## Publishing

`commit`, `pull`, `push`, `check`, `lint` and `gc` for a jj repository whose `alpha` several sessions share. It needs only Bun, jj
and mise. `apply` writes `.publishing/`: `publish.ts`, `tasks.toml` with those tasks, and `SHA256SUMS`. The `typescript` preset adds
`.oxlint/tasks.toml` with `setup`, `fmt`, `fix`, `test`, `up` and the parts of `lint`. A repository includes them and writes only what
is its own:

```toml
[task_config]
includes = [".publishing/tasks.toml", ".oxlint/tasks.toml"]   # in this order, before the repository's own files

[tasks]
"lint:data" = "bun tools/check-data.ts"   # every lint:<name> is part of lint, and so of push and check
```

- What a repository leaves out is in `ignorePatterns` of `.oxlintrc.json`, `[fmt] ignorePatterns` of
  `bunfig.toml` and `knip.jsonc`. Knip finds the programs
  in the tasks of `mise.toml`, so name no `tools/*.ts` as an entry; it does not read included files, so
  name `**/*.test.ts`, and write the repository's own tasks in `mise.toml` itself. Before you
  delete a program that it reports, ask whether a person starts it by hand: then it needs a task.
- `lint:<a>:<b>` is not part of `lint`. Formatters of other languages: `lint:fmt-rust` to verify, `fmt = { depends = ["fmt:rust"] }` to
  write, which mise joins with the shared `fmt`.
- `push` and `check` refuse a gate (`commit`, `push`, `check`, `lint`, `fmt:check` and their parts) that is not read from the copy.
  A replacement needs a line in its file: `# replaces <task> -- <reason>`. A task with only `depends` in `mise.toml` adds to the
  shared one, and what it adds starts first. So what only `check` runs is added to `test`: `test = { depends = ["floor"] }`. `commit`, `pull`,
  `push`, `check` and the two that install first, `push:check` and `check:parts`, may not be added to (`mise-contract`).
- With `includes` mise no longer reads `mise-tasks`, `.mise/tasks` or `mise/tasks` by itself: list the ones the repository uses.

- The shared `fmt` and `lint` leave out the copies and `.agents`. Before the first `mise run fmt`, add other records that stay as they were
  written, such as evidence, to `ignorePatterns`.
- `commit` and `push` refuse a session in the shared checkout and name the commands that move its files to a workspace of its own. The
  owner publishes from there whatever it holds. A session whose environment names no session counts as the owner.
- A README begins with the shared way to start, and `lint:start` prints it when it does not. It installs mise when that is missing,
  fetches the repository and runs `bootstrap`, which makes the clone a jj repository that follows `alpha` and runs `setup`. What a
  machine needs stands in `[tools]` and `setup`, nowhere else. Before
  the block of a private repository stands: "Private: set the machine up with [dotfiles](https://github.com/fuyutarow/dotfiles) and run
  `gh auth login` first." dotfiles brings gh and lets git ask it, so nothing else is needed. In a
  clone made by hand, `commit`, `push` and `pull` say what is missing.
- `.config/mise/` holds what is the same in every repository: the Bun that runs the copies, jj, and the platforms of the locks. `push` and
  `check` refuse a `mise.toml` that declares one of them too. To raise Bun, change `publishing/tools.toml` and `mise.toml` here and apply
  the preset again; `stale` names who has not.
- `lint:lock` refuses a tool or a skill that is declared and not locked. `push` and `check` ask it before any task, because an install
  writes what is missing into `mise.lock`. In a CI, where nobody has settings of their own, use `mise install --locked`; on a person's
  machine that flag also asks for a lock of their own skills, and refuses a sound repository.
- `push:publish <commit id>`, if there is one, moves the remote `alpha` in place of `jj git push`, for a repository where another program
  must admit the commit. `push` then asks the remote whether the commit is there, whatever the task said, and starts again when
  someone came first.
- `[vars] push_leaves_out = "<top folder> ..."` in `mise.toml` keeps folders out of the checkout that a push checks, for many files that
  something else judges. No check of the push sees them, `lint` and `fmt:check` included; `check` still does.
- `push:release`, if there is one, changes files such as versions in the tree that leaves and prints the title of their commit.
- A test that failed and passed on its second try does not stop a check; the record names it, and `require` prints it.
- A deploy starts with `bun .publishing/publish.ts require <revision>`, which refuses a content that `check` has not passed.

The `julia`, `rust` and `python` presets already hold the publisher and include its tasks; nothing is added by hand.

## Julia, Rust and Python

```sh
mise run preset -- apply rust --to <empty directory>    # or julia, python
cd <that directory> && jj git init --colocate && mise trust && mise run setup   # rust has no setup
```

Each gives `mise.toml` with `fmt`, `lint`, `test`, `up`, `commit`, `pull`, `push` and `check`, and the files those tasks read.
All of them belong to the repository after the first `apply`, except the files in `.publishing/`.
`push` also needs a remote named `origin` with an `alpha` bookmark.

## Several languages in one repository

Apply one preset, then merge the other language's tasks into its `mise.toml` by hand; a second `apply` keeps the file.
Name the parts by language (`fmt:julia`, `fmt:rust`) and let `fmt`, `fmt:check`, `lint`, `test` and `up`
depend on them. A manifest below the root needs its path in each command
(`cargo fmt --manifest-path harness/Cargo.toml --all`). For TeX, take the `latex:*` tasks of the `latex` preset and add
`latex:check` to what `test` depends on.

## TypeScript

- `house.oxlintrc.json`: the lint level. A rule is in it when the failure it prevents fits in one sentence.
- `.oxlintrc.json`: the repository's differences, each with its reason.
- `tsconfig.json`: the compiler options; `tsconfig.vendored.json` holds the repository's own excludes.
- `.mise/conf.d/typescript.toml` and `.mise/mise.lock`: the agent skills of the tools that the preset brings, now knip. mise joins them with the
  `[skills]` of the repository, which names only the skills of its own tools: when you add a tool, look whether it ships one. Never put
  them into personal settings. `lint:lock` refuses one that is not locked.
- To take the preset, or after a change to `[tools]` or `[skills]`: run `mise lock`, commit `mise.lock`, then `mise run setup`. When setup
  warns that a skill "exists and is not a link mise made", look into that folder, remove it, and run setup again.
  Where semlint is strict about files, add `.mise/` to `[files] ignore` of `semlint.toml`.
- `mise.toml`: the tasks `setup`, `fmt`, `lint`, `test`, `fix`, `up` and `check`.

`bun lint` reads these files from Bun 1.5.0 on, which the publishing preset brings. Which rules apply is decided with the
`configuring-typescript-projects` skill.
