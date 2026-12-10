# Environment, Running, Output & Idioms (§3, §5, §6, §7) — portable

Host-agnostic. Paths use a project-local environment (`--project=.`); adapt to your own
project/output layout. None of this assumes a specific host.

Contents:
- §3.1 Installing Julia
- §3.2 Project environment & packages
- §3.3 Reproducibility
- §3.4 Experiment management — DrWatson
- §3.5 TTFX (time to first execution) — the layered countermeasure map
- §3.5.1 Shipping a `.so` — PackageCompiler `create_library` vs `juliac --trim`
- §3.6 Runtime launch settings
- §5 Running Julia code
- §6 Quick reference: Julia idioms
- §7 Output files
- §8 Related: interactive local development
- §8.1 Notebooks, literate reports & documentation

---

## 3.1 Installing Julia

Use **juliaup**, the official cross-platform version manager — it handles install, multiple
versions, and updates uniformly across macOS / Linux / Windows.

```bash
# macOS / Linux
curl -fsSL https://install.julialang.org | sh      # or: brew install juliaup   (macOS)
# Windows
#   winget install julia -s msstore

juliaup status
julia --version
```

Choose the version through `runtime-upgrades.md`, then use `juliaup add X.Y.Z` and
`julia +X.Y.Z --project=.` with the verified exact patch substituted.
Do not change the global default as a side effect of project setup.
If juliaup is unavailable, use the official platform binary or the repository's declared toolchain.
Record the runtime separately from dependency resolution (§3.3).

## 3.2 Project environment & packages

Always work in a dedicated project environment, never the global one. `--project=.` keeps deps
isolated and reproducible.

```bash
mkdir -p myproject && cd myproject
julia --project=. -e '
  import Pkg
  # AD frontend + a backend + verification tooling is the common base:
  Pkg.add(["DifferentiationInterface", "ADTypes", "ForwardDiff",
           "JET", "Chairmarks"])      # adjust per task — see packages.md
  Pkg.precompile()
'
```

Use `--project=@name` instead of `--project=.` for a shared named environment reused across
projects. Heavy packages (HomotopyContinuation, DifferentialEquations, Symbolics, Oscar,
Reactant) take 2–5 minutes (Reactant longer, due to XLA artifacts) on first install +
precompile. This is normal — do not assume the process has hung.

## 3.3 Reproducibility

Manifest policy is owned by `packaging.md` §PK4. When that profile commits a manifest, restore the
identical environment with:

```bash
julia --project=. -e 'import Pkg; Pkg.instantiate(); Pkg.precompile()'
```

The manifest reproduces dependency resolution, not the entire runtime platform.
Record Julia and platform details separately when numerical or binary reproducibility needs them.
A reusable library must also test a fresh resolution from `Project.toml` and `[compat]`.

## 3.4 Experiment management — `DrWatson` (the layer above environment reproducibility)

**Precedence — check first.**

| Repo class (`keeping-research-notebooks` homes §0 predicate) | Experiment layer | Layout |
|---|---|---|
| notebook | the store: runs via the repo launcher, runners as apparatus records, results as run artifacts | `keeping-research-notebooks` homes §0 (its root-deny list); no DrWatson |
| plain | DrWatson, as below | §3.4 four-layer boundary |

Reproducibility has **two layers**; §3.3 is only the lower one. For research that runs many
parameterized experiments, **`DrWatson.jl` is the default** for the upper (experiment) layer — do
not hand-roll path strings, ad-hoc filenames, or "did I already run this?" logic.

```
Experiment layer  : DrWatson — savename / produce_or_load / tagsave / datadir   ← this section
Environment layer : Project.toml / Manifest.toml (§3.3; policy in packaging.md)  ← already covered
```

Core API (the parts that earn their keep):

```julia
using DrWatson
@quickactivate "MyProject"          # activate the project env from anywhere in the tree

params = Dict(:layer => 3, :lr => 1e-3, :act => "relu")
savename("model", params, "jld2")   # "model_act=relu_layer=3_lr=0.001.jld2" — deterministic, sorted

# Path resolution from the project ROOT regardless of cwd (never build paths by hand):
datadir("sims", savename(params, "jld2"));  srcdir();  scriptsdir();  plotsdir()

# Skip expensive recompute: load if a result for these params exists, else run f and save:
data, file = produce_or_load(params, datadir("sims")) do p
    run_expensive_simulation(p)     # only called on a cache miss
end

# Embed the git commit (+ dirty/patch state) INTO the saved data → trace any result to its code:
@tagsave(datadir("res", savename(params, "jld2")), Dict("result" => out))

# ONE driver sweeps MANY runs (never one script per parameter); then collect all runs into one table:
for p in dict_list(Dict(:lr => [1e-2, 1e-3], :seed => 1:5))
    produce_or_load(p, datadir("sims")) do q; run_expensive_simulation(q); end
end
df = collect_results!(datadir("sims"))   # every saved run → one DataFrame for comparison/plots
```

Discipline — the experiment-script **lifecycle** (this is what prevents the #1 research-repo rot:
hundreds of accreted one-off scripts, an ever-growing "canonical" index, results un-retrievable):

- **An experiment is a *run* (parameterized, recorded) — NOT a file.** Never write one script per
  parameter/seed/cell and commit it. Collapse near-duplicates (`foo_d3p5.jl`,`foo_d3p6.jl`,… or
  `foo`,`foo2`,`foo_v3`) into ONE driver parameterized by `dict_list`/`@dict`/`ENV`, then sweep.
  Numbered/suffixed variants are duplication fossils — merge on sight.
- **Four-layer boundary** (DrWatson × RSE canon):
  - `src/` — reusable functions/types, **produces no output**. Promotion rule: *the moment a logic
    is needed by a 2nd script, lift it to `src/` and make both scripts thin callers* (DRY / single
    authoritative representation). `src/` is a proper module/package.
  - `scripts/` — **thin canonical drivers**: declare *which `src` fn × which config → which artifact*.
    Logic does NOT live here. (Earlier guidance "scripts is the disposable driver" was wrong —
    scripts/ is canonical; the disposable layer is `_research/`.)
  - `_research/` — one-off exploration / WIP / alpha. **gitignore it** like `data/` (Wilson 2017
    §3c: don't version what is auto-regenerable). This is the disposable layer, not VC-first-class.
  - `test/` + `docs/` — the **distillation sink** for stable results.
- **Distill, then discard.** When a result stabilizes → (a) a `src/` function, (b) a regression
  `test`, (c) a `docs/` derivation; **then delete the exploration script.** The authoritative record
  is the `@tagsave`d data (git-commit embedded) + the distilled src/test/docs — *not the script body*.
  A "canonical scripts" index that only grows is the failure mode; distillation=deletion is the
  lifecycle's terminal step.
- **`produce_or_load` / `collect_results!` are the default driver form** (not optional): idempotent
  re-runs remove the "keep the script around to re-run it" pressure; one
  `collect_results!(datadir(...))` replaces a pile of `bench_*`/`compare_*` scripts.
- **`@tagsave`** records *which code produced which artifact* — the experiment-layer analogue of
  committing the Manifest. Use it for any result you might cite later.
- **`dict_list`** is for **experimental design** (hyperparameters, physical regimes, seeds) — it is
  **NOT** a license for the FORBIDDEN "grid sampling instead of solving the optimization" of §2.0.2.
  Sweep experiments, not the math you should be optimizing or solving exactly.

RSE grounding (this lifecycle is the literature consensus, not a style preference): DRY / single
authoritative representation — Wilson 2014, *Best Practices for Scientific Computing*
(10.1371/journal.pbio.1001745); `results/` are disposable / version only hand-made artifacts —
Wilson 2017, *Good Enough Practices* (10.1371/journal.pcbi.1005510); track the provenance of every
result (mechanized by `@tagsave`) — Sandve 2013, *Ten Simple Rules for Reproducible Computational
Research* (10.1371/journal.pcbi.1003285); reusable logic in a package, analysis only calls it —
Marwick 2018, *research compendium* (10.1080/00031305.2017.1375986); DrWatson — Datseris 2020, JOSS
(10.21105/joss.02673).

## 3.5 TTFX (Time To First eXecution) — the layered countermeasure map

**TTFX** means time to first execution; time to first plot is one workload-specific example.
Define the measured boundary: process startup, package loading, first useful call, or the complete command.
A persistent depot permits cache reuse but does not guarantee it: source, dependency, runtime,
CPU target, compiler flags, and invalidations can change which images are usable.
Use fresh processes with both reusable-cache and deliberately cold states; measure warmed execution separately.
Use an isolated depot for deliberately cold measurements; do not erase a shared depot to create a benchmark condition.

| Layer | Mechanism | Caches | When to apply |
|-------|-----------|--------|---------------|
| **0** | Julia ≥1.9 package images (`Pkg.precompile`, §3.3) | native code captured by package precompilation | ordinary baseline; compilation consumes time, disk, memory, and admitted CPU |
| **1** | `PrecompileTools.@compile_workload` | native code of **your** hot path | a package you author + call repeatedly |
| **2** | custom sysimage (PackageCompiler) / JuliaC | selected frozen package versions/methods or a bundled binary | measured load/first-call bottleneck or a deployment contract |

**Layer 0 — package images (automatic, the floor).** Since Julia 1.9, `Pkg.precompile()` writes
*native* code into package images, not just lowered IR. This is why the precompile step in §3.2
is a TTFX lever, not merely a dependency-resolution step. It does not precompile every future
argument specialization. Check actual reuse and remaining first-call compilation on the intended workload.

**Layer 1 — `PrecompileTools.jl` (package-author side).** Lets a package run a representative
workload **at precompile time**, so the relevant native code lands in the package image. Apply
when you author a package whose hot path is called across many `julia -e` invocations.

```julia
using PrecompileTools: @setup_workload, @compile_workload
using DifferentiationInterface: AutoForwardDiff, prepare_gradient, gradient
import ForwardDiff

@setup_workload begin
    x_small = randn(8)
    backend = AutoForwardDiff()
    @compile_workload begin
        my_cost(x_small)
        prep = prepare_gradient(my_cost, backend, x_small)
        gradient(my_cost, prep, backend, x_small)   # warm the DI+backend path
    end
end
```

Keep `@compile_workload` at module top level; put unneeded input-generation compilation in `@setup_workload`.
Exercise representative small input types and paths, with no training run, external side effect, or unbounded input.
Measure its precompile time, image size, loading, and first useful call before retaining it.
For a single long computation, startup work may be amortized; demonstrate a material benefit before adding a workload.

**Layer 2 — custom sysimage / AOT binary.** Two distinct tools for a *persistent* host or a
deployment target:
- **PackageCompiler** can reduce package-loading and covered first-call work through a custom sysimage.
  Embedded packages and dependencies are locked to the image's versions and take precedence over the active project.
  Include representative precompile calls; merely embedding a package does not compile every method specialization.
  Measure the gain and rebuild when the version or CPU contract changes; no sub-second guarantee follows.
- **JuliaC.jl** (Julia ≥1.12) is a companion built on PackageCompiler, with compile/link/bundle steps
  for executables, shared libraries, sysimages, and object/bitcode outputs. Trimming is optional.
  Choose full-runtime bundling versus trimming from the deployment contract; a dynamic research workload
  does not have to become trim-compatible merely to use JuliaC. Validate a trimmed kernel's reachable code
  and produced artifact separately (§3.5.1).

Primary sources checked 2026-10-26:
[PrecompileTools](https://julialang.github.io/PrecompileTools.jl/stable/),
[sysimage version/workload limits](https://julialang.github.io/PackageCompiler.jl/stable/sysimages.html),
[JuliaC](https://github.com/JuliaLang/JuliaC.jl), and
[package-image cache keys](https://github.com/JuliaLang/julia/blob/v1.13.2/doc/src/devdocs/pkgimg.md).

### 3.5.0 Cold start of runs launched from per-commit snapshots `[dated:2026-10]`

A launcher using a new immutable snapshot path can repeatedly invalidate local-package caches.
First time imports in fresh processes with `InteractiveUtils.@time_imports` and inspect actual cache reuse.
There is no universal one-second import threshold: dependency loading and initialization can also dominate.
The canonical-bind recipe below is a Linux-specific remedy for a demonstrated path-key problem,
not a prerequisite for every Julia launcher. Validate isolation, permissions, and cache behavior on the target host.

| Observation / constraint | Mechanism (Julia 1.11–1.13) | Action |
|---|---|---|
| New directory per commit; every local package and its dependents recompile | Package images of a path-dev'd package OUTSIDE the depot record its absolute source path; a different path is a stale cache. `@depot` relocation applies only to files under a `DEPOT_PATH` entry | Give every run ONE canonical path: private mount namespace + bind mount of that run's snapshot (`unshare -rm sh -c 'mount --bind "$snap" "$canon" && exec julia --project="$canon/envs/…" …'`). Concurrent runs of different commits stay isolated; only packages whose bytes changed recompile |
| Several stable "slot" directories instead | Each distinct path holds its own cache header (up to `JULIA_MAX_NUM_PRECOMPILE_FILES`, default 10) | Rejected: N slots cost N cold compiles; prefer the single canonical path |
| Syncing a slot or snapshot | Source staleness is size + content hash since 1.11, not mtime | Preserve bytes and the loaded path; mtime games neither help nor are needed |
| Precompile workload trains a model | Precompile runs in every changed snapshot and inside the run's memory/time envelope | Keep `@compile_workload` tiny (one representative call per hot type); never training |
| GPU first call still slow after warm imports | CUDA.jl ≥ 6.3 with GPUCompiler 2 stores GPU inference in package images; PTX/SASS are not cached | A small GPU `@compile_workload` (opt-in, CUDA functional) cuts it; for seconds-scale loops add a commit-pinned resident worker (no Revise, restart per commit, RSS/VRAM caps) |
| Import of the frozen dependency layer (~5–10 s) dominates | — | Last resort: sysimage of the dependency layer only (never the local packages); not `juliac --trim` for dynamic GPU/AD graphs |

Source: research project launcher, 2026-10-03 — registered run 556 s → 133 s after path stabilization; advice cross-checked with Codex (gpt-6.1-sol) and Grok, both ranking the canonical bind path first.

### 3.5.1 Shipping a `.so` / shared library — two routes

"Can Julia produce a shared library?" — **yes, stably, and it has for years.** Only the *small
trimmed* variant is unstable. Never answer "Julia can't make a .so", and never default to trim.
(Facts verified against PackageCompiler docs / julia release branches `[dated:2026-07]` — the
trim status row below is the fastest-moving fact in this skill; re-verify per the staleness
registry, SKILL.md header.)

| | Route A — PackageCompiler `create_library` | Route B — `juliac --trim` |
|---|---|---|
| Status | established full-runtime bundling route | validate the exact Julia/JuliaC release and trim mode; `--experimental` requirements depend on the build |
| Artifact | full bundle: your lib + `libjulia` + stdlibs + `artifacts/` — order 100 MB+ | small executables/libraries (trimmed "hello" ~1 MB) |
| Hard requirement | `@ccallable` C-ABI entry functions; PackageCompiler's app-relocatability rules apply | ALL code reachable from the `entrypoint` statically resolvable — one leftover dynamic dispatch = compile-time **"Verifier error: unresolved call / invoke / ccallable"** (safe mode) |
| Use when | server-side / internal deploy / embedding into a Python wheel — size irrelevant; usable TODAY | size-constrained / edge deploy, and ONLY when kernel + deps are type-stable end-to-end |

**Route A contract**: entry points are `Base.@ccallable` functions with C-ABI types; the bundle
emits `include/julia_init.h` + `lib/` (+ `share/julia`); the caller **must** call
`init_julia(argc, argv)` before any entry point (thread count etc. pass as CLI-style args) and
should call `shutdown_julia(retcode)` at exit. Plan **one Julia runtime per process**:
the ordinary runtime's `jl_init` may only be called once per process lifetime (embedding manual).
Do not independently initialize conflicting runtime bundles. JuliaC also exposes `--privatize` for
runtime-symbol isolation on supported Unix targets; that option alone does not verify multi-runtime
initialization, thread, memory, or artifact compatibility. Test the concrete host/bundle arrangement.

**Route B discipline**: the `@ccallable` surface uses concrete C-ABI types (`Ptr{Float64}`,
`Csize_t`, …) and must be dispatch-free; every reachable path obeys type stability
(performance.md §2.1). Note the barrier inversion: a function barrier (§2.1.3) does NOT help
*inside* a trimmed artifact — the barrier's dynamic call is precisely an unresolved site. Put
the dynamic shell in the HOST language (Python/C caller) and compile only the static kernel.
Deps must be type-stable by construction: runtime-typed packages (TOML, CSV, DataFrames)
conflict with trim; type-stable alternatives (TypedTables, StructArrays) work
("This Month in Julia World" newsletter, julialang.org/blog/2026/02/this-month-in-julia-world).

## 3.6 Runtime launch settings

- **Threading default changed**: `julia` (no `-t`) starts with 1 worker + 1 interactive thread
  (`-t1,1`). For agent/CI/recordable work, take explicit `N` from the admitted resource manifest;
  `agent-resource-run` exports `JULIA_NUM_THREADS=N` and CPU affinity. **Never use `-t auto` in
  those runs.** For an unrecorded local interactive run only, use an explicit `-tN`. **Do not key
  buffers on `threadid()`** — the interactive/worker split makes this unsafe (use OhMyThreads,
  toolchain.md §2.9.4).
- Budget GC, BLAS, and precompilation pools as well as Julia worker threads; CPU detection is not a reservation.
- For release-specific API and CPU-default changes, use `runtime-upgrades.md`.
- The Julia 1.12 `@atomic` addition covers indexed references such as `@atomic v[3] += 4`.
  Ordinary atomic struct-field assignment is not the newly introduced feature.
  Check the collection's atomic support and ordering requirements before relying on indexed atomics.
- AOT and trimming decisions remain in §3.5.1, not a second release-summary recipe.

## 5. Running Julia Code

Always use the project environment:

```bash
julia --project=. -e '
  # code here
'
```

For longer scripts, write to a `.jl` file:

```bash
julia --project=. script.jl
```

For parallel computation, create and admit the resource manifest first. The runner supplies `N` and
affinity; do not add an independent auto-sized pool. Do NOT key buffers on `threadid()`
(toolchain.md §2.9.4 / §3.6):

```bash
agent-resource-run --manifest /absolute/path/job.resource.json -- \
  julia --project=. script.jl
```

## 6. Quick Reference: Julia Idioms

```julia
# Comprehension
[x^2 for x in 1:10 if isodd(x)]

# Enumerate (i is 1-based) / zip / destructuring
for (i, v) in enumerate(collection); end
for (a, b) in zip(xs, ys); end
a, b, c = (1, 2, 3)

# Multiple dispatch (the core paradigm)
f(x::Int)           = "integer"
f(x::Float64)       = "float"
f(x::AbstractArray) = "array of $(eltype(x))"

# Annotate as generally as possible (SciML style):
splicer(arr::AbstractArray, step::Integer) = arr[begin:step:end]   # not Array{Int}, Int

# Scope: normal locals need no keyword; let creates a fresh hard-local binding.
# const is for globals or const fields in mutable structs, not local variables.
const MAX_ITERS = 100
let x = 5
    println(x)
end

# Struct: immutable by default; mutable only for identity/state mutation.
struct Point; x::Float64; y::Float64; end
mutable struct State; position::Float64; velocity::Float64; end

# Do-block (anonymous function as first arg) / pipe
map(collection) do x; x^2 + 1; end
[1,2,3] |> sum |> sqrt
```

## 7. Output Files

Write results into your project/output directory. **Pick the tool by data shape — don't hand-roll a
parser:**

- **Simple numeric matrix / homogeneous array** → `DelimitedFiles` (`writedlm` / `readdlm`). The
  zero-extra-dependency choice; fast + low compile-latency on small homogeneous data.
- **Real tabular data** (headers, quoting, embedded delimiters/newlines, `missing`, mixed/typed
  columns, large or multithreaded reads) → `CSV.jl` + `DataFrames.jl` / `Tables.jl` (packages.md §4).
- **A structured document another process writes or reads** (JSON/JSONL config, an API payload, a
  sidecar someone else's tool emits) → that is the *interchange* axis, not this one: packages.md §4
  "Data — Interchange" owns the package choice (`JSON.jl` v1, **not** JSON3) and the
  parse-to-a-type-at-the-boundary rule. Do not persist your own results this way — that axis ends
  at `JLD2`.
- **Hand-rolled `readlines` + `split` + `tryparse` is an ANTI-PATTERN for real CSV** — it silently
  mishandles quoting/escaping/`missing`/mixed types. Justified only as a niche perf trick for a
  *guaranteed-trivial, fixed* format (lazy/partial reads, minimal allocation), never as the default.
  If you don't want a dependency, `readdlm` already IS the no-extra-dep answer — reach for it, not a
  bespoke parser.

```julia
using DelimitedFiles          # ← must be in [deps] + [compat]; see note
writedlm("results.csv", data, ',')
```

**`DelimitedFiles` is an *upgradeable* stdlib** (since Julia 1.9), and this changes how you depend on
it. It is bundled/pre-installed — so `using DelimitedFiles` works in the *default* env via `@stdlib`
— and there is **no plan to remove or unbundle it** (the roadmap makes *more* stdlibs upgradeable,
not fewer; JuliaLang/julia#50697). BUT because it ships as a versioned *package* (not baked into the
sysimage), any package that `using`s it **must declare it in `[deps]` + `[compat]`** like a normal
dependency: omitting `[deps]` breaks loading, omitting `[compat]` fails registration /
`Aqua.test_deps_compat` and forgoes upgrade protection. This is just the §3.2 / §9 rule ("every
`using` is in `[deps]`, added at point of use") applied to stdlibs — leaning on implicit `@stdlib`
loading in a script works today but is the fragile pattern. So the fix for "DelimitedFiles is a
dependency risk" is **declare it**, not rewrite I/O by hand.

(If the runtime has its own output/sharing convention — a designated outputs directory, an
artifact upload step — follow that host's convention for the final deliverable.)

## 8. Related: Interactive Local Development

This skill targets **correct, performant batch/script code**. Live REPL iteration is a related
but separate workflow; the tools below shine when a JIT-warm REPL is preserved across edits.

- **Revise.jl + `startup.jl`** — auto-reload edited modules without restarting Julia. Put it in
  `~/.julia/config/startup.jl` so every session loads it automatically:
  ```julia
  # ~/.julia/config/startup.jl
  try
      using Revise
  catch e
      @warn "Revise init failed" exception=e
  end
  ```
  For struct/const redefinition, check the runtime and installed Revise support; follow the
  world-age caveat in `runtime-upgrades.md`. A warm REPL is useful during iteration, but final
  verification uses a fresh process so old bindings cannot hide an initialization problem.
- **TestItems.jl / ReTestItems.jl** — modern test discovery integrated with the VS Code Julia
  extension (`@testitem` blocks).
- **JETLS** — new compiler-powered language server (needs 1.12+); slated to replace
  LanguageServer.jl as the VS Code default `[dated:2026-07]` (re-check before recommending as
  default); real-time type-error diagnostics while editing.
- **Cthulhu.jl** — interactive descend into inferred IR; use when `@code_warntype` is too
  shallow (performance.md §2.1).
- **Debugger.jl / Infiltrator.jl** — interactive REPL debugging.

## 8.1 Notebooks, literate reports & documentation — one first choice each

Three distinct jobs. In a plain repo these are where the DrWatson `notebooks/` / `papers/` / `docs/` folders
(§3.4) get filled (a notebook repo places them per `keeping-research-notebooks` homes §0), and they are how a research project keeps **"which formula / which
generalization is the current theory"** from going missing: the artifacts are Git-tracked text, so
the evolution of the theory reads as a history rather than a pile of overwritten files.

| Job | First choice | Avoid / legacy |
|---|---|---|
| Interactive / exploratory research notebook | **`Pluto.jl`** (`.jl`) | Jupyter `.ipynb` for anything version-controlled |
| Literate publication report (HTML/PDF) | **`Quarto`** | `Weave.jl` (older, less maintained) |
| Package API documentation site | **`Documenter.jl`** | hand-written HTML |

- **`Pluto.jl` is the first choice for research notebooks.** Files are plain-text `.jl`
  (Git-diffable line by line); the notebook is **reactive** — changing a cell re-runs its
  dependents, so there is **no hidden out-of-order execution state** (the classic Jupyter
  reproducibility trap); and the environment (`Project.toml` + `Manifest.toml`) is **embedded in
  the file**, so it reproduces its exact deps. Honest caveat: a Pluto `.jl` is a valid script but
  carries Pluto cell markers + the embedded Manifest — diffable and reproducible, **not** a "clean"
  hand-written script.
- **Avoid `.ipynb` under version control.** It is JSON with execution outputs baked in: diffs are
  unreadable, merge conflicts corrupt the file, and saved cells hide stale execution order. Use it
  only when an external deliverable (shared Jupyter/Colab) forces it.
- **`Quarto`** for the "one step before the paper" literate report: `.qmd` → high-quality HTML/PDF
  with LaTeX math beside live results. The modern successor to `Weave.jl`.
- **`Documenter.jl`** builds the documentation site from docstrings; pair it with the `docs/`
  folder DrWatson scaffolds.

In a repo with no records store (§3.4 precedence), the practical answer to *"which formula is current?"*: current logic lives in `src/` (architecture.md
§10), its **evolution** lives as Git-tracked Pluto/Quarto notebooks in `notebooks/`, and every
saved result is bound to its code version via DrWatson `@tagsave` (§3.4). No artifact is orphaned
from the theory state that produced it.
