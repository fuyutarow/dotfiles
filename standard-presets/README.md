# Standard presets

Configuration that other repositories share, one directory per language.

```sh
mise run preset -- list
mise run preset -- apply typescript --to ~/Workspace/example   # writes; the repository's own files are kept
mise run preset -- diff typescript --to ~/Workspace/example    # exit 1 when its copy differs from here
```

`<language>/preset.toml` names each file and where it goes. A file with `createOnly = true` is a starting point: it is written
once and belongs to the repository afterwards. Every other file belongs here; `apply` overwrites it. `checksums` names the
file where `apply` records the SHA-256 of the files that belong here, so a repository can refuse an edited copy on a fresh
clone, without this checkout:

```sh
shasum -a 256 --check --quiet .oxlint/SHA256SUMS
```

After a change to a preset, run `diff` for the repositories in `consumers.toml` and apply it there.

## TypeScript

- `house.oxlintrc.json`: the lint level. A rule is in it when the failure it prevents fits in one sentence.
- `.oxlintrc.json`: the repository's differences, each with its reason.
- `tsconfig.json`: the compiler options; `tsconfig.vendored.json` holds the repository's own excludes.
- `mise.toml`: the tasks `setup`, `fmt`, `lint`, `test`, `fix`, `up` and `check`.

It needs Bun >= 1.5.0, whose `bun lint` reads these files. Which rules apply is decided with the
`configuring-typescript-projects` skill.
