# Cargo project configuration

Apply from dotfiles with `mise run preset -- apply rust --to /path/to/repo`;
compare with `mise run preset -- diff rust --to /path/to/repo`.
The destination must exist. Files the repository already has are kept, except `.publishing/publish.ts`.

`Cargo.toml` is a virtual workspace over `crates/*`, with one starter member `crates/app` (Cargo refuses a workspace
without members). Members inherit its edition. Merge `member-lints.toml` into each new member's manifest; it is an opt-in
fragment, not a standalone package. Choose package names, versions, dependencies and MSRV for the project.

`rustfmt.toml` and `clippy.toml` intentionally contain only comments: the skill
prescribes rustfmt defaults and no custom Clippy options. Lint levels belong in
`Cargo.toml`. `mise.toml` covers one workspace with default features; review feature and target coverage for the project.
`push:check` compiles for clippy in a new checkout, so its time grows with the dependencies.

## Inventory disposition

Locations below refer to the facts-presets inventory at base revision `6f21acb0`.
The skill retains explanations; reusable configuration lives here.

| Inventory row                                             | Disposition                                                                                                                                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `project.md:11` edition/resolver                          | Moved to `Cargo.toml`; skill links there.                                                                                                                                                                          |
| `project.md:24` MSRV                                      | Stays: `1.NN` is a placeholder for the project's tested minimum, not a value to copy.                                                                                                                              |
| `project.md:36` dependency features                       | Stays: clap/config feature selections illustrate a dependency-specific rule, not universal dependencies.                                                                                                           |
| `project.md:39` dependency inheritance                    | Stays: table names and the member opt-in explain sharing; no dependency or version is prescribed.                                                                                                                  |
| `project.md:92` workspace lints                           | Moved to `Cargo.toml`; skill links there.                                                                                                                                                                          |
| `project.md:101` member lints                             | Moved to `member-lints.toml`; skill links there.                                                                                                                                                                   |
| `project.md:137` xtask body (mise row)                    | Stays: a code-generation task is a project-specific runner example, not a task every Cargo project has.                                                                                                            |
| `project.md:140` mold flags                               | Stays: optional linker selection requires the target and linker installation; unconditional copying would change platform requirements.                                                                            |
| `project.md:147` profiles                                 | Moved to `Cargo.toml`; skill links there.                                                                                                                                                                          |
| `performance.md:26` profile values                        | Replaced with a link to `Cargo.toml`.                                                                                                                                                                              |
| `performance.md:33` native CPU flags                      | Stays: hardware-specific optimization is conditional on known deployment CPUs.                                                                                                                                     |
