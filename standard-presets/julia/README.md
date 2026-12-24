# Julia package configuration skeleton

Apply from dotfiles with `mise run preset -- apply julia --to <repo>`.
Compare with `mise run preset -- diff julia --to <repo>`.

This is a package skeleton. Set the package name in `Project.toml` and `test/Project.toml` (default `MyPackage`), then
run `mise run setup` once: `tools/setup-identity.jl` writes a new UUID into both, and creates `src/<Name>.jl` and `test/runtests.jl`. Until then
`test` and `up` fail on the placeholder UUID, which must never be used as a package identity.

The default joint workspace includes the existing test project. Add docs and
benchmark projects only when needed, then use the expanded workspace declaration
shown in `Project.toml`. The workspace sets the Julia compatibility floor to 1.12;
reusable libraries choose the lowest line actually tested, and application or
research environments match their pinned runtime. A library supporting 1.11 must
use isolated tests instead of this workspace layout.

`mise-tasks.toml` is installed as `mise.toml`. Runic lives in the shared `@runic` environment, which the format tasks
install when it is missing. Runic has no formatter settings file; no JuliaFormatter configuration is introduced.
