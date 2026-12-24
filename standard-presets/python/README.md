# uv project configuration

Apply with `mise run preset -- apply python --to <repo>` and compare with
`mise run preset -- diff python --to <repo>`. The target directory must exist.

`pyproject.toml` combines the writing-python skill's uv guard, conservative
Python floor, exact Ruff pin, house Ruff policy, and strict Pyright setting.
`uv-project` and `0.1.0` are scaffold metadata: rename them for the project.
The default is an application without a build backend. Use `uv add` for actual
runtime dependencies and commit the resulting `uv.lock`; no generated lockfile
or environment is shipped here: `mise run setup` writes `uv.lock`, and `push` refuses a tree without it.
`tests/test_scaffold.py` exists because pytest fails a run that collects no test; replace it with the first real one. Update the Ruff dependency and hook revision
together when deliberately upgrading.

`mise.toml` declares Bun and uv under `[tools]` and the tasks `setup`, `fmt`, `lint`, `test`, `up`, `commit`, `push` and
`check`. No task runs Pyright yet.

The manifest also ships two optional examples, without activating them:

- `examples/pyproject-pytorch.toml` is a fragment to merge only for PyTorch
  projects. It preserves the skill's dependencies, platform markers, and indexes.
- `examples/script.py` carries the original PEP 723 header. Adapt its dependency
  list for the script being authored; it is independent of the enclosing project.

The skill retains conditional rules for dependency groups, workspace membership,
non-PyPI sources, publishing backends, custom-index isolation, and incremental
strict rollout. These describe choices for a particular project, rather than
additional configuration to apply to every empty repository.
