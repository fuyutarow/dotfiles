# Agent Skills

Operating manuals for AI coding agents, installed for Claude Code and Codex by `mise run skills:sync`.
Each active skill is a durable rule-set the agent loads on demand.
Retired manuals are listed in [the archive](../../archives/skills/README.md); they are not callable skills.
A reference to a retired skill means its archived contract, not automatic reactivation.

The active collection contains in-house manuals only. This page is the human map;
the canonical trigger definitions live in each skill's `SKILL.md` frontmatter. The upstream
agx skill `driving-agx` is declared separately in [`agents/skills.thirdparty.toml`](../skills.thirdparty.toml).

## Collection design invariant

MECE is a property of the **whole collection**, not a reason to maximize the number of skills. Decompose
work first as **function × state transition × artifact**; only then assign each artifact one owner.
Neighboring descriptions carry reciprocal typed cuts, and a broad entrypoint composes stage owners
without reimplementing them. Create a new skill only for a demonstrated ownership void. MECE applies
to declared responsibilities and artifacts; open-world content keeps an explicit `OPEN` residual rather
than pretending unknown unknowns are exhaustively enumerable.

Collection mission: maximize valid knowledge discovery per unit time through Experimental and
Formal Methods. `base-skill` owns the admission test; activity counts alone do not meet it.

## Authored

### Writing & communication

- [`linting-prose`](linting-prose/) — Catch word/sentence tics, jargon, and buried conclusions in reader-facing prose before shipping.
- [`documenting-software`](documenting-software/) — Write and review software docs for specialist and non-specialist readers alike: standard or defined terms only, a plain opening the precise body implies, evidence status on each claim, one home per fact.
- [`issuing-technical-memoranda`](issuing-technical-memoranda/) — Issue a technical memo by fixing its wrapper — cover, authority line, addressee, release marking — while the body stays deliberately unregulated.
- [`compiling-latex`](compiling-latex/) — Modern repo-native LaTeX/Beamer: mise, latexmk, tex-fmt, chktex for building and linting papers.

### Design & interfaces

- [`designing-cli-contracts`](designing-cli-contracts/) — Design or audit a reusable CLI's contract: consumers, grammar, effects, stdout/stderr and machine route, outcomes, compatibility.
- [`designing-web-ui`](designing-web-ui/) — Design and review screens from actors, jobs and objects before URLs; make each act's effect, wait and failure legible; walk finish, error, quit and resume on the running app.
- [`designing-version-schemes`](designing-version-schemes/) — Design versioning as a compatibility, chronology, and release-order contract; verify the target comparator and ranges.

### Research & thinking

- [`surfacing-blind-spots`](surfacing-blind-spots/) — Expose hidden premises and human tacit constraints in an existing plan/frame; emit a bounded blind-spot packet, not solutions.
- [`forming-hypotheses-from-anomalies`](forming-hypotheses-from-anomalies/) — Explain an observed contrast and record the vocabulary grounds; preserve distinct rival explanations.
- [`acting-on-hypotheses`](acting-on-hypotheses/) — Test and commit an expensive/irreversible forward bet under uncertainty via Map-Loop-Leap; cheap deterministic reversible probes use the domain/plain executor.
- [`codifying-doctrine`](codifying-doctrine/) — Codify and audit the ordered trade-off rules that let distributed actors decide alike when nobody can confer; every rule names what it sacrifices, and agreement is measured, not asserted.
- [`forging-novel-theses`](forging-novel-theses/) — Generate traceable, testable thesis candidates for a selected problem; every output remains a candidate.
- [`systematizing-knowledge`](systematizing-knowledge/) — Turn a source corpus into a traceable, method-fit position without forcing taxonomies, grades, or explanations.
- [`systematizing-theories`](systematizing-theories/) — Build one theory's axioms, definitions and results; update exact statements and dependent predictions as findings arrive.
- [`governing-research-documentation`](governing-research-documentation/) — Govern a research-document portfolio: admission, authority, evidence lineage, review, retirement, and deletion.

#### Research responsibility map

Partition **decisions**, not people or subject areas. Each row owns one kind of result; a task may
need several rows. Applying another skill does not require another agent, a new record, or a pause.
This is the collection's responsibility map. Individual skills own the detailed contracts.

**Knowledge operations** change what can be claimed. Select by the requested result:

| Input → operation | Result | Sole owner |
|---|---|---|
| Source corpus → synthesize its evidence | Known/uncertain/disputed/missing position, or source-side DONOR SET | `systematizing-knowledge` |
| Existing plan/frame → expose assumptions | Blind-spot packet; no proposed solution | `surfacing-blind-spots` |
| Observed P versus expected Q → construct an explanation | HYPOTHESIS and vocabulary grounds | `forming-hypotheses-from-anomalies` |
| Bounded local frame supplied/agreed in the task and sourced seed → transform | Unranked CANDIDATE or MAPPING-BREAK | `forging-novel-theses` |
| Bounded statements/findings → construct or revise theoretical relations | THEORY MAP / THEORY CHANGESET | `systematizing-theories` |

**Execution and commitment** determine what to do with current knowledge:

| Decision | Owned result | Sole owner |
|---|---|---|
| Does evidence justify one costly/hard-to-reverse bet? | Precommitted test table and Commit/Pivot/Kill | `acting-on-hypotheses` |
| Who executes, sees, verifies or stops a ticket? | Dispatch/visibility/lifetime contract | `base-coord` |
| Under which resources does a compute job run? | Resource manifest and admission | [`agent-resource-run`](../../tools/agent-resource-run/README.md) |

Domain executors implement, measure or check proofs. Scheduling their work does not manufacture a validity
judgment, a proof certificate or adoption authority.
Question clarification within an authorized local task stays with its content owner.

**Governance** applies only to the state or profile being governed:

| Decision | Owned result | Sole owner |
|---|---|---|
| Which documents are authoritative, retained or retired? | Document admission/lifecycle | `governing-research-documentation` |
| What task state survives handoff or compaction? | TASK-CONTINUATION | `continuing-long-running-tasks` |
| Which trade-off wins when actors cannot confer? | Ordered doctrine | `codifying-doctrine` |

Ordinary theoretical or experimental work does not require creating a programme, section or fleet.

For theory work, construct one bounded chain in `systematizing-theories`, discharge one exact proof
obligation or run one discriminating check, then incorporate the qualified return into the theory. Existing obligations go directly to work; no corpus survey or openings sheet
is required. For an empirical anomaly, form/transform candidates only as needed, discriminate,
qualify the result, and revise the affected theory. These are feedback loops, not a mandatory staircase.

### Agent harness

- [`continuing-long-running-tasks`](continuing-long-running-tasks/) — Keep one evidence-linked task record trustworthy across compact, resume, and Codex/Claude handoff.
- [`driving-antigravity`](driving-antigravity/) — Drive the Antigravity CLI (`agy`) as a headless worker: multi-vendor roster on one subscription, no per-call meter, unconfined by default.
- [`driving-grok`](driving-grok/) — Drive xAI's Grok Build CLI (`grok`) as a headless worker: metered + real sandbox, but an EXFIL-RISK data-minimize law, catalog by probe.
- [`driving-cocoindex`](driving-cocoindex/) — Route declared query shapes through `repo-retrieve`: ccc for concepts/structure, rg for lexical enumeration.

### Coding & proofs

- [`refactoring-code`](refactoring-code/) — Behavior-preserving structural change toward 責務分界/局所化; harshly refuses 場当たり churn; enforces the two hats and name-your-oracle.
- [`writing-julia`](writing-julia/) — Write correct, fast Julia for research — reach for it before any Julia coding or numerics.
- [`writing-julia-gpu-kernels`](writing-julia-gpu-kernels/) — Write and optimize CUDA.jl GPU kernels — or prove you shouldn't (vendor libs and fusion beat hand kernels).
- [`writing-typescript`](writing-typescript/) — House TypeScript idioms (`satisfies` over `as`, `??` over `||`, ts-pattern, zod) when writing or reviewing `.ts`.
- [`configuring-typescript-projects`](configuring-typescript-projects/) — Set up, migrate or level a TypeScript project: compare the lint rules in force with a reference repository before calling it done.
- [`writing-tests`](writing-tests/) — Add a test only after breaking the promise it guards; list real combinations first; one shared, checked fake per external system; measure before cutting.
- [`writing-bun-scripts`](writing-bun-scripts/) — Local automation in Bun TypeScript: zero-config single-file scripts, Bun.$/spawn+timeout, pinned bunx, and the bash→TS refactor map.
- [`running-python-tools`](running-python-tools/) — Run every Python tool via uv/uvx instead of pip, keeping environments isolated and reproducible.
- [`wiring-mise-tasks`](wiring-mise-tasks/) — One mise verb contract for every repo (fmt/f, lint, test, up, check…): naming grammar, per-language templates, and a resolution gate that catches drift.
- [`wiring-repositories`](wiring-repositories/) — Which wiring layers a repo admits, the order whose violations are silent, the git-hook shape, and a floor that audits the joint for life.
- [`driving-git`](driving-git/) — Operate git by job: unambiguous verbs (switch/restore), enumerated commits, ceremony sized by blast radius, a receipt closing every operation, and a shared-checkout protocol.

### Systems & security

- [`operating-wsl2-on-windows`](operating-wsl2-on-windows/) — Operate a WSL2 compute host on Windows: why C: fills while the guest looks healthy, the disk-reclaim levers, the host-number measurement traps, and recovery when the box wedges.

### People & media

- [`transcribing-media`](transcribing-media/) — Transcribe authorized audio/video locally into text or subtitles via Whisper.


---

<sub>Index is hand-curated; `mise run lint:skills-index` checks every skill dir is listed. Summaries are human paraphrases — each `SKILL.md` frontmatter is the source of truth for triggers.</sub>
