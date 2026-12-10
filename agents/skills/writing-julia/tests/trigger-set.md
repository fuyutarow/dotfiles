# writing-julia — fire / no-fire trigger set (F3 artifact)

Desk-check this table against the FULL skill collection (not just this description) after any
description edit. Added v2607.1.0 (type-discipline reforge); expanded v2607.1.1 (Effective Julia
near-miss guardrails); overhauled v2607.2.0 — architecture asks added to FIRES (they were in the
description but untested), no-fire set rebuilt as TRUE near-misses (the old set was far-language
asks — Rust/TS/C++ — which test nothing). Expanded v2609.1.0 with JG6 package-contract asks.

## FIRES

### Core (methodology / performance / types)

| Ask | Why |
|---|---|
| 「この Julia コード、勾配計算が遅い — 速くして」 | hot path + AD → §2.1 / autodiff.md (co-fire i&d if behavior changes) |
| "Julia から .so って作れるの?" / "ship a Julia shared library" | §3.5.1 two-route map |
| "`juliac --trim` が verifier error で落ちる" | trim = dispatch-free surface + type-stable deps |
| 「この struct のフィールド型これでいい?」 (Julia code in play) | §2.1.2(b) non-concrete fields |
| 「Julia の let / const って JavaScript と同じ感じで使う?」 | setup.md §6 / performance.md §2.2 scope guard |
| "`Val(:fast)` にしたら Julia は速くなる?" | §2.1.4 Val guardrail |
| 「Julia の2重ループ、行と列どっちを内側にする?」 | §2.5 column-major loop order |
| 「この型、mutable struct にすべき?」 | §2.1.2 struct mutability rule |
| 「Julia では動的 dispatch 禁止を coding 規約にすべき?」 | §2.1.1 — the exact overcorrection this reforge encodes |
| "PackageCompiler で sysimage/ライブラリを作りたい" | §3.5 Layer 2 / §3.5.1 |
| "JET で type stability をチェックして" | §2.1.5 / §2.8 |
| "Julia で数値実験のスクリプトが増殖して管理できない" | §3.4 DrWatson lifecycle |

### Architecture (JG3 — added v2607.2.0; description triggers on these, so F3 must test them)

| Ask | Why |
|---|---|
| 「Julia の関数名を BlueStyle にして、整形は Runic のままにしたい」 | §10.1.1 separates naming from formatting; §10.5 still forbids exports |
| 「Julia の内部ファイル名はどう付ける?」 | §10.1.1 role-file house convention; PK1 keeps the package entry point |
| 「Julia パッケージの `include` の順番でエラーが出る / UndefVarError」 | §10.1 boss-file include order |
| 「struct A が B を参照して B も A を参照する — 循環依存どう解く?」 | §10.2 hoist abstract types to interfaces.jl |
| 「パッケージが大きくなってきた。submodule に分けるべき?」 | §10.3 ownership/lifecycle lookup |
| "Plots のサポートを optional dependency にしたい / Requires.jl 使う?" | native extension only; Requires.jl is forbidden |
| 「他人のパッケージの型に自分のメソッドを生やしていい?」 | §10.6 type piracy — NO; Aqua catches it |
| 「`export` と `public` どっち使う? API はどう見せる?」 | §10.5: export禁止、`public` only |
| 「Julia package の export を全面禁止して」 | JG7 ZERO-EXPORTS gate + PK7 migration |
| "Make `using MyPkg` inject no member names" | zero exports; module binding only |
| 「`@reexport` も Reexport.jl も全部禁止」 | JG7 forbids both syntax and dependency |
| 「依存 package の bare `using` もCIで落として」 | strict ExplicitImports settings (§10.5.1) |
| 「既存 package の export を全部 public に移して」 | breaking migration; retain no shim |
| "MethodError: ambiguous — 曖昧性エラーの直し方" | §10.6.1 method ambiguity / `@which` tracing |
| 「パッケージ読み込みが遅くなった — invalidation って何?」 | §10 TTFX & invalidation hygiene |
| 「Julia の `-O3` は常に速い？ `-O0` をデバッグに使ってよい？」 | `compilation.md`: split steady-state, TTFX, and bounds/debugging questions before choosing a flag |
| "Should we ship this Julia job with `--optimize=3` or `-C native`?" | `compilation.md`: a representative measurement plus deployment CPU contract, never a blanket `-O3` answer |

### Packaging (JG6 — identity, dependency contract, distribution)

| Ask | Why |
|---|---|
| 「Julia の package と普通の project environment、何が違う?」 | PK0 controls identity and manifest policy |
| 「新しい Julia パッケージの構成を PkgTemplates で作って」 | PK1/PK2, then JG3 for source topology |
| 「パッケージ名、repo、フォルダ、`src/*.jl` のどこに `.jl` を付ける?」 | PK1 locus lookup |
| "Should a Julia library commit Manifest.toml?" | PK4 consumer-profile decision |
| 「この依存は deps、weakdeps、test workspace のどれ?」 | PK3 role lookup |
| 「モノレポ内の未登録 package を `[sources]` と workspace でつなぎたい」 | PK0/PK3/PK5 |
| "Move this optional Plots integration to a package extension" | PK3/JG6 contract + JG3 ext module |
| 「General に登録できる状態か確認して release したい」 | PK7/PK8 release gate |
| "Ship this Julia package as a CLI with `[apps]`" | PK9 experimental app branch `[dated:2026-09]` |

### Data axes (added v2608.2.0 — the description now triggers on JSON/JSON3/TOML interchange)

| Ask | Why |
|---|---|
| 「Julia で JSON 扱うなら何使う?」 / "which JSON package for Julia" | interchange axis → `JSON.jl` v1; JSON3 is deprecated `[dated:2026-08]` |
| 「JSON3.read のこのコードを移行して」 | migration traps: `allownan` default flip, truly-lazy `JSON.lazy`, StructTypes→StructUtils |
| 「この JSON を struct に読み込みたい」 | `JSON.parse(s, T)` — the typed parse IS the function barrier (§2.1.3) |
| 「NaN を含む結果を JSON に書いたら例外で落ちる」 | v1 `allownan=false` by default on write; pre-1.0 JSON.jl and `JSON3.write` wrote it silently |
| 「実験結果をファイルに残したい」 vs 「別言語のツールに渡したい」 | tests the axis split: persistence (JLD2→HDF5/Arrow) vs interchange (JSON.jl) |
| 「サンプル JSON から Julia の struct 定義を生成したい」 | the ONE surviving JSON3 use (`@generatetypes`) — emit then commit, never a runtime dep |

## Julia 1.13 safety and latency cases (2026-10-26)

These are scoped design-review oracles, not performance measurements.

| Request or observation | Required decision | Reject |
|---|---|---|
| Julia 1.13 default Pkg.test passed code using @inbounds | Require the explicit --check-bounds=yes safety lane and an index/axes argument | Default tests prove checked bounds |
| Generic AbstractArray kernel assumes indices start at one | Use axes/eachindex or establish the one-based restriction before unchecked access | 1-indexed everywhere |
| Warm microbenchmark is fast but each CLI invocation is slow | Measure fresh-process loading/TTFX and warmed execution separately | A hot benchmark proves acceptable startup |
| Persistent depot but recompilation continues | Inspect cache key/flags/source/dependency/runtime and invalidation facts | Persistent storage guarantees cache reuse |
| JuliaC requested for a dynamic application | Consider full bundling; trimming is optional and separately verified | All JuliaC usage requires trim-compatible dependencies |
| Custom sysimage selected | Record locked versions, covered calls, CPU targets, rebuild conditions, and observed latency | Project manifest overrides embedded package versions |
| All cold data is parameterized to reduce dispatch | Assess specialization/compiler/image cost and keep deliberate dynamic data behind a barrier | More specializations are free |
| Faster implementation changes derivative or floating-point result | Preserve the declared numerical contract; reject or explicitly reauthorize the semantic change | Newer syntax or AD guarantees the desired mathematics |

## NN stack decision cases (v2609.5.0)

These exercise selection after invocation; they do not claim measured runtime compatibility.
The expected decisions are evaluated against `references/nn-stack.md`.

| Request | Expected decision | Reject |
|---|---|---|
| New CPU Lux training loop with ordinary operations | Eager Lux; Zygote as initial house choice; explicitly load backend | Claim that installing Lux automatically installs Zygote |
| Softmax in a numerical objective without a model | NNlib direct dependency; ordinary AD reference if differentiated | Add Lux solely to obtain softmax |
| Compile a generic array function with XLA | Reactant; test tracing/control-flow assumptions | Require Lux for every Reactant computation |
| New model explicitly requested in Flux | Preserve Flux | Override the request with the Lux default |
| Mutable Lux loss fails with Zygote on a GPU | Check standalone Enzyme support for that operation/device; test gradients | Assume Enzyme supports it or automatically require Reactant |
| CPU Lux throughput bottleneck | Permit a measured Reactant trial including compilation cost | Exclude CPU from escalation or assert universal fastest backend |
| Lux inference without gradients | No AD dependency solely for inference | Add Zygote or Enzyme without a differentiation need |
| Custom CUDA kernel for an unsupported primitive | Route device implementation to writing-julia-gpu-kernels | Treat NNlib presence as proof the operation is already supported |

## Runtime and numeric-syntax cases (v2609.6.0)

| Request | Expected decision | Reject |
|---|---|---|
| Repair `x[4e-3]` for a loop variable `e` | Inspect intended equation; use explicit multiplication; verify index and element | Interpret it as multiplication, or silently cast the float to Int |
| Is `4 * e - 3` the same as `4 * (e - 3)`? | Preserve grouping; at e=5 distinguish 17 from 8 | Add parentheses as a semantics-preserving fix |
| Ban dangerous coefficient spelling | Explicit multiplication in index/size/offset formulas; verify actual lint rule if enforcement is requested | Ban all e/f variable names or all scientific constants |
| Can legal syntax have a style lint? | Separate syntax legality from policy and supported tooling | Claim legality makes lint impossible; invent a rule name |
| Check a likely runtime type error with JET | report_call/test_call on concrete signatures | Use report_opt as the sole error check |
| JET gives no errors through dynamic calls | Disclose unreachable callees and keep runtime/numerical tests | Certify the whole program as correct |
| JET installed after Julia upgrade | Check functional support and availability; report a skipped gate if unavailable | Count successful import or skipped tests as analysis success |
| Pick 1.10 LTS for a new public-only authored package | Reconcile with the existing 1.11 API floor | Override the floor because LTS is labeled stable |
| Select latest stable Julia | Check dated official support table and exact installed version | Treat dev NEWS as a release announcement |
| Upgrade to 1.13 on Apple Silicon | Recheck actual thread pools and numerical/API tests | Promise optimal P/E-core scheduling |
| Turn on trim/BOLT for faster delivery | Route trimming to concrete artifact validation and BOLT to build-specific measurement | Promise generic trimming safety or universal speedup |
| Redefine a struct in a warm REPL | Check old values/methods and verify in a fresh process | Assume old instances were migrated |

## Device ownership cases — JG8 (v2610.3.0)

Source incidents: firefly-stream-mp `select_exec(vram_bytes)`, run2610_0121sqxbq, finding2610_0122as8aq.

FIRES (expected decision from `references/architecture.md` §10.10):

| Ask | Expected decision | Reject |
|---|---|---|
| 「device を typesafe にしたい / デバイスを型で持たせて」 | `struct S{B<:KA.Backend}` with `device::B`; one checked builder; `device_ownership.jl` | A runtime `exec` flag field of abstract type |
| "Pick GPU when the manifest declares VRAM, else CPU" | Refuse: the caller passes `device`; VRAM only admits and sizes | `vram_bytes > 0 ? GPUExec() : CPUExec()` |
| 「この run が GPU で走ったか receipt から分からない」 | The receipt and registered rows write `device = string(nameof(typeof(state.device)))` | A 30-minute profile as the only residency proof |
| "This part calls `Array(x)` to silence a scalar-indexing error" | Repair per GKR §0b; the source check fails a transfer outside a boundary | Host evacuation outside a boundary |
| 「ラウンドのループ内で D2H が何回あるか test で固定したい」 | Declare each boundary's max per warmed step; `DEVICE_BOUNDARY_CALLS` gates it (0 inside the loop) |
| 「Julia の run がなぜか CPU で走っていた / GPU のはずなのに」 | Device came from a budget or a default → caller passes `device` from the manifest's `device.kind`; the receipt records it. Desk-check: matches only through Julia context or `デバイスの型`; no description token for silent CPU runs (listing budget, 60 chars left) | Count by reading a profile once |
| "A helper allocates scratch with `CuArray(zeros(...))`" | `similar(x)` or `KA.allocate(state.device, T, dims)` | A part choosing its own device |

MUST NOT FIRE as JG8 (near-miss):

| Ask | Route |
|---|---|
| 「この kernel を `get_backend(x)` で launch したい」 | kernel launch → `writing-julia-gpu-kernels` |
| "Profile the step for HtoD/DtoH copies (GKR)" | step residency evidence → `writing-julia-gpu-kernels` GKR |
| 「Lux モデルの ps/st を GPU に載せる書き方」 | Lux device object → `references/nn-stack.md`, not §10.10 |
| "How much VRAM may this job reserve?" | resource admission → `tools/agent-resource-run/README.md` |
| 「Int32 の atomic をこの kernel で使ってよいか」 | kernel atomics → `writing-julia-gpu-kernels` (`memory-and-warps.md` §7 owns atomics; it has no Int32-value rule yet — open there) |
| "A function already receives a CuArray; may a CUDA method be selected by its type?" | yes, dispatch on the array type is allowed; JG8 governs the policy choice only |

## MUST NOT FIRE (near-miss — same vocabulary, different owner)

| Ask | Route |
|---|---|
| 「この Julia プロジェクトの README を整理して」 | prose/document → `structuring-documents` / `linting-prose` (Julia is the topic, not the code) |
| 「Julia で書いたこの結果を Lean で形式化したい」 | → `proving-theorems` (the ask is the PROOF; this skill only if the Julia side also changes) |
| 「論文の式が恒等式か Julia で記号的に検算して」 | → `verifying-symbolic-identities` (rung and RECEIPT); this skill co-fires for the Julia it runs |
| "my identity checks used isapprox at a few points — enough?" | → `verifying-symbolic-identities` (R5 relabel) |
| "uv で Python の数値実験環境を作って" | numerics vocabulary but Python tooling → `running-python-tools` |
| 「JuMP と Gurobi のライセンス形態は?」 | ecosystem question, no code to write — plain answer |
| 「Julia という言語の歴史と設計思想を教えて」 | encyclopedia ask, no code — plain answer |
| 「Julia の `export` / `public` の歴史と仕様だけ説明して」 | descriptive language fact, no artifact decision — plain answer |
| 「Runic と BlueStyle の歴史を教えて」 | descriptive comparison, no code or package decision — plain answer |
| 「この Julia リポジトリを git subtree で分割したい」 | VCS surgery, not Julia structure — plain task (refactoring-code if code moves) |
| 「Project.toml を署名・canonicalize する仕様を決めたい」 | trust/integrity contract → `governing-configuration-systems`; Julia parsing may co-fire |
| 「GitHub 上の repo 名だけ変更したい。package metadata は変えない」 | VCS/hosting operation; JG6 fires only if package identity or registered URL changes |
| 「この OSS package のライセンスを法的に選んで」 | legal/license decision, not Julia packaging mechanics |
| 「NumPy の column-major/row-major の違いは?」 | memory-order vocabulary but Python/NumPy — plain answer (fires here ONLY if a Julia port is in play) |
| 「行列積の計算量を説明して」 | math theory, no Julia code — plain answer |
| 「CUDA.jl の `@cuda` カーネルが `InvalidIRError` で落ちる」 | device-side → `writing-julia-gpu-kernels` (this skill co-fires only for the host-side type discipline underneath) |
| "CuArray のコードが遅い / occupancy を上げたい" | GPU performance → `writing-julia-gpu-kernels` (DECISIVE cut: runs on the device) |
| 「Python の `json` モジュールで dict を読みたい」 | JSON vocabulary, no Julia in play → `running-python-tools` / plain answer |
| 「TypeScript で JSON を型安全にパースしたい」 | same parse-to-a-type rule shape, different language → `writing-typescript` |
| 「Python package の `__all__` を空にして」 | Python API surface → `writing-python` |
| 「Rust の `pub use` / re-export を禁止して」 | Rust API surface → `writing-rust` |
| 「この Web API の JSON レスポンス仕様を設計して」 | schema/API design, no Julia code — plain answer (`structuring-documents` if the deliverable is a doc) |
| 「jq で JSON を整形するワンライナー教えて」 | shell tooling, no Julia — plain answer |

## Co-fire order checks (not fire/no-fire — sequencing)

| Ask | Expected order |
|---|---|
| 「Julia のこのモジュールに機能を足して」 | repository instructions and this skill for Julia-specific guidance |
| 「この Julia パッケージ、リファクタして」 | `refactoring-code` (two hats / oracle / deny-gate) governs → this skill supplies JET/Aqua bracket + JG3 transforms |
| 「Julia で数値計算を GPU 化したい」(型設計から) | this skill (JG2 type discipline) co-fires BEFORE `writing-julia-gpu-kernels` — instability that is slow on CPU is a compile error in a kernel |
| 「サブエージェントに Julia の rank 探索を並列実行させたい。RAM と GPU 上限も決めて」 | this skill owns Julia method/run discipline; `tools/agent-resource-run/README.md` owns the envelope/admission and is read before the pilot |
| 「動かない Julia コードをデバッグして」 | repository instructions and this skill for Julia-specific diagnosis (`@code_warntype`, JET) |
| 「Julia package を含む新しい repo を一式 scaffold して」 | `wiring-repositories` chooses layers/order → this skill owns JG6 package contents |
| 「既存 Julia package の export を全廃して breaking release にして」 | follow repository instructions for migration → JG7 + PK7 enforce zero exports |
| 「edition の state を GPU 対応にして、device を引数で選ばせたい」 | this skill JG8 (state type, entry argument, receipt) → `writing-julia-gpu-kernels` GKR/GK for the step and kernels |
