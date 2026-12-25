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
shasum -a 256 --check --quiet .oxlint/SHA256SUMS
```

After a change to a preset, `mise run pull` in dotfiles names every repository in `~/Workspace` whose copy is old
(`mise run preset -- stale`). Tell its owner; whoever works there applies it, and that repository's checks judge the change.

## Publishing

`commit`, `pull`, `push` and `check` for a jj repository whose `alpha` several sessions share. It needs only Bun, jj and mise.
`apply` writes `.publishing/`: `publish.ts`, `tasks.toml` with those tasks and `lint:publishing`, and `SHA256SUMS`. The repository
includes the tasks and adds what only it can know:

```toml
[task_config]
includes = [".publishing/tasks.toml"]   # first

[tasks]
"push:check" = ["bun install --frozen-lockfile", { tasks = ["fmt:check", "lint"] }]   # seconds; the checkout is new
"check:parts" = { depends = ["fmt:check", "lint", "test"] }
lint = { depends = ["lint:publishing", "lint:ts"] }
test = 'bun test --parallel ${CHECK_REPORT:+--retry=1 --reporter=junit --reporter-outfile="$CHECK_REPORT"}'
```

- To replace one of the shared tasks, write it in `mise.toml` **with a `run`**, or in a file included after `.publishing/tasks.toml`.
  A task in `mise.toml` that has only `depends` does not replace the shared one: mise 2026.12 joins the two field by field, so an old
  `check = { depends = [...] }` would run its parts and the publisher. Name that one `check:parts`. `mise-contract` refuses the joined form.
- With `includes` mise no longer reads `mise-tasks`, `.mise/tasks` or `mise/tasks` by itself: list the ones the repository uses.
  It is silent about an included file that is not there; `mise-contract` refuses that.

- Keep the copy out of the repository's formatter and linter (`ignorePatterns` in `.oxlintrc.json`, `.prettierignore`):
  `bun fmt` would rewrite it, and the checksum would no longer match.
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
Name the parts by language (`fmt:julia`, `fmt:rust`) and let `fmt`, `fmt:check`, `lint`, `test`, `up`, `push:check` and
`check:parts` depend on them. A manifest below the root needs its path in each command
(`cargo fmt --manifest-path harness/Cargo.toml --all`). For TeX, take the `latex:*` tasks of the `latex` preset and add
`latex:check` to `check:parts`.

## TypeScript

- `house.oxlintrc.json`: the lint level. A rule is in it when the failure it prevents fits in one sentence.
- `.oxlintrc.json`: the repository's differences, each with its reason.
- `tsconfig.json`: the compiler options; `tsconfig.vendored.json` holds the repository's own excludes.
- `mise.toml`: the tasks `setup`, `fmt`, `lint`, `test`, `fix`, `up` and `check`.

It needs Bun >= 1.5.0, whose `bun lint` reads these files. Which rules apply is decided with the
`configuring-typescript-projects` skill.
