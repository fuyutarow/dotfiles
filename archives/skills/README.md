# Archived skills

## 2026-12-11 owner-approved retirement

Salvage: move `archives/skills/<name>/` back to `agents/skills/<name>/`, delete its row here, and run `mise run skills:sync`.
A = 60 日間の呼出し 0 で、入口から届かない skill。B1 = 入口から届くが、呼出し 0 で、機械が読まない（文として名を挙げるだけ）。

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`auditing-research-processes`](auditing-research-processes/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`designing-presentations`](designing-presentations/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`driving-bibifi-cycles`](driving-bibifi-cycles/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`driving-jujutsu`](driving-jujutsu/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`governing-configuration-systems`](governing-configuration-systems/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`growing-oss-adoption`](growing-oss-adoption/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`keeping-research-notebooks`](keeping-research-notebooks/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`practicing-tiger-style`](practicing-tiger-style/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`proving-theorems`](proving-theorems/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`raising-resolution`](raising-resolution/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`structuring-documents`](structuring-documents/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`supervising-research-programmes`](supervising-research-programmes/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`validating-experimental-evidence`](validating-experimental-evidence/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`verifying-symbolic-identities`](verifying-symbolic-identities/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`writing-python`](writing-python/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`writing-rust`](writing-rust/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 B1 | none |
| [`renting-cloud-gpus`](renting-cloud-gpus/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。区分 A | none |

## 2026-12-24 retirement

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`continuing-long-running-tasks`](continuing-long-running-tasks/SKILL.md) | 2026-12-24 | 60 日間の session 開始 4,813 回のすべてで記録が無く、最後の記録は 2026-10-14。scripts と hook は履歴にある | `agents/claude/CLAUDE.md` の Compact instructions |
| [`driving-cocoindex`](driving-cocoindex/SKILL.md) | 2026-12-24 | 作り手が保守する公式の skill がある。自作は ccc 0.2.37 で測り、8 月から更新が無かった | `ccc` (cocoindex-io/cocoindex-code)、この機械の事実は [config/cocoindex/README.md](../../config/cocoindex/README.md) |

## 2026-12-11 consolidation (redesign phase 4b)

Salvage: the same three steps as the section above; a skill with a `package.json` also needs its path entry in
`tsconfig.json` and a `bun install`. The overlap with each successor is quoted, with line numbers, in
the standard-skills repository at `.agents/redesign/phase4/4b/consolidation.md`.

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`forging-skills`](forging-skills/SKILL.md) | 2026-12-11 | 規則が `base-skill` と重なる（owner の決定 2026-12-09）。60 日間の呼出し 3。checker の `skill-check` は [`tools/skill-check`](../../tools/skill-check/) に残る | `base-skill` |
| [`orchestrating-agents`](orchestrating-agents/SKILL.md) | 2026-12-11 | 規則が `base-coord` と重なる。60 日間の呼出し 1。計算資源の申告（P7）と中間生成物の再利用（P10）は [`tools/agent-resource-run/README.md`](../../tools/agent-resource-run/README.md) へ移した | `base-coord` |
| [`writing-technical-japanese`](writing-technical-japanese/SKILL.md) | 2026-12-11 | 規則を持たない振り分けで、3 本の振り分け先のうち 2 本が退役済み。60 日間の呼出し 1。別名の command `/koreo`（呼出し 0）も消した | `linting-prose` |
| [`directing-research`](directing-research/SKILL.md) | 2026-12-11 | 旧い呼出しの振り分けで、60 日間の呼出し 0。v1 の記録の checker は `scripts/` に残る。v1 の記録が残っているかと、agx の repository からの参照は確かめていない | none |
| [`commanding-research-fleets`](commanding-research-fleets/SKILL.md) | 2026-12-11 | 60 日間の呼出し 0、owner 承認 2026-12-11。`base-coord` とは中心の規則が逆なので統合しない。`fleet_policy.toml` を既定の憲章として読む `/assign`（呼出し 0）の command と hook も消した。戻すには、この commit の前の版から両方を取り出す | none |

## 2026-10-30 owner-requested consolidation

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`designing-by-contract`](designing-by-contract/SKILL.md) | 2026-10-30 | Owner-requested consolidation of live decisions | `base-usecase-first` |
| [`designing-interactions`](designing-interactions/SKILL.md) | 2026-10-30 | Owner-requested consolidation of live decisions | `designing-cli-contracts` |
| [`designing-developer-diagnostics`](designing-developer-diagnostics/SKILL.md) | 2026-10-30 | Owner-requested consolidation of live decisions | `designing-cli-contracts` |
| [`practicing-unix-philosophy`](practicing-unix-philosophy/SKILL.md) | 2026-10-30 | Owner-requested consolidation of live decisions | `base-usecase-first` |

The complete packages are preserved byte for byte outside discovery.

## 2026-10-29 owner-requested consolidation

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`base-architecture`](base-architecture/SKILL.md) | 2026-10-29 | Owner-requested retirement of `base:architecture_2610.1`; its universal file/export/builder counts, component-publication ban and exclusive use-case ownership conflict with the current practice system | `base:usecase-first_2610.8`, deployed separately; preserves contract traceability, responsibility boundaries, scoped static checks and checked removal within its existing practice structure |

The archived package is the complete deployed manual, preserved byte for byte.
It is historical evidence, not an active alias or executable policy. Its source document
is removed from the publisher; deployment removes both managed registrations.
The successor does not inherit the archived universal prescriptions.

## 2026-10-26 TigerStyle reorganization

The [former Tiger risk/conformance workflow](practicing-tiger-style-ledger/SKILL.md)
is preserved as history. Its T0–T4 ledger and risk tiers are not upstream TigerStyle.
The active `practicing-tiger-style` follows the complete pinned upstream guide.
`designing-type-contracts` was renamed and expanded into
[`designing-by-contract`](designing-by-contract/SKILL.md), the single
owner of static and runtime invariant enforcement. The old name is not an active alias.

Skills retired from `agents/skills/`. Nothing here is linked into any agent (`mise run link:skills`
only reads `agents/skills/`), so an archived skill never fires; the directory keeps the text
reachable without `git log`.

## 2026-10-24 upstream replacement

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`driving-xmsg`](driving-xmsg/SKILL.md) | 2026-10-24 | Owner-requested retirement after agx 1.5.0 shipped its own messaging/dispatch skill; the in-house text is preserved outside discovery | `driving-agx` from `fuyutarow/agx`, declared in [`agents/skills.thirdparty.toml`](../../agents/skills.thirdparty.toml) |

## 2026-10-23 owner rule: no project names

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`driving-polysearch-v1`](driving-polysearch-v1/SKILL.md) | 2026-10-23 | Owner rule: dotfiles must not contain proper nouns of the operator's other projects; the project is frozen and the skill drives its CLI | none; the project's own repository owns its CLI usage |

## 2026-10-22 owner-requested retirement

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`implementing-and-debugging`](implementing-and-debugging/SKILL.md) | 2026-10-22 | Owner-requested retirement; complete two-file historical package preserved byte-identically outside discovery | No new replacement skill. Ordinary work follows repository instructions and existing language/domain owners. |

The archived name is a historical reference only: never call or automatically re-enable it.
The package contains only the historical manual and verification ledger, with no executable consumer.

## 2026-10-21 owner-requested retirement

| Skill | Archived | Why | Successor |
|---|---|---|---|
| [`messaging-codex-sessions`](messaging-codex-sessions/SKILL.md) | 2026-10-21 | Owner-requested retirement; exact frozen source preserved, active Codex-only entrypoint removed | `driving-agx` from `fuyutarow/agx`, declared in [`agents/skills.thirdparty.toml`](../../agents/skills.thirdparty.toml), now owns the upstream messaging/dispatch guidance. |
| [`operating-the-harness`](operating-the-harness/SKILL.md) | 2026-10-21 | Owner-requested retirement; callable guidance and mandatory invocation were removed | No replacement skill. Use each repository's declared configuration and executable checks; `scripts/harness/` retains the two shared checks. |

The archived package retains the complete historical source, including copies of the two check
scripts. The live executable owners are [`scripts/harness/scope-check.ts`](../../scripts/harness/scope-check.ts)
and [`scripts/harness/gate-diagnostics-check.ts`](../../scripts/harness/gate-diagnostics-check.ts).

| Skill | Archived | Why | Successor |
|---|---|---|---|
| `sandbox-sdk` | 2026-09-27 | Removed upstream: cloudflare/skills replaced it on 2026-08-07 (PR #92, f96bff7) with skills of different names | `sandbox-stable`, `sandbox-next`, `sandbox-migrate-to-next` in cloudflare/skills (not vendored here) |
| `turnstile-spin` | 2026-09-27 | Never invoked here (no recorded use); its worker template targets Cloudflare Workers, where Temporal is unconfirmed, so it could not meet the repo-wide Date ban without risking deployed customer Workers | still current upstream: `skills/turnstile-spin` in cloudflare/skills — re-vendor from there if needed |

## 2026-10-03 unused-skill retirement

Retired after zero recorded invocations in the supplied usage snapshot and more than 30 days since repository admission. Sources remain intact. Additions from the last 30 days are retained.

Archived names in an active manual refer to the contract below; read the archived source when that contract is needed. Do not call or automatically re-enable a retired skill. Executable tools remain with their existing owners.

| Skill | First repository admission | Archived | Reason |
|---|---|---|---|
| [`agents-sdk`](agents-sdk/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`arguing-research-papers`](arguing-research-papers/SKILL.md) | 2026-07-08 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`cloudflare`](cloudflare/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`cloudflare-email-service`](cloudflare-email-service/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`cloudflare-one`](cloudflare-one/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`cloudflare-one-migrations`](cloudflare-one-migrations/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`directing-research-sections`](directing-research-sections/SKILL.md) | 2026-08-04 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`durable-objects`](durable-objects/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`linting-sui-move`](linting-sui-move/SKILL.md) | 2026-07-04 | 2026-10-14 | Restored for source review, then replaced by official Mysten Labs packages; no distinct authored capability demonstrated |
| [`mintlify`](mintlify/SKILL.md) | 2026-08-15 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`operationalizing-research-gaps`](operationalizing-research-gaps/SKILL.md) | 2026-08-06 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`prompting-llms`](prompting-llms/SKILL.md) | 2026-07-03 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`recovering-poisoned-context`](recovering-poisoned-context/SKILL.md) | 2026-07-01 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`securing-remote-access`](securing-remote-access/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`workers-best-practices`](workers-best-practices/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`wrangler`](wrangler/SKILL.md) | 2026-06-19 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |
| [`driving-serena`](driving-serena/SKILL.md) | 2026-07-28 | 2026-10-03 | 0 recorded uses; beyond newcomer grace |

Recent unused additions retained: `driving-jev` and `typesafe-ai` (2026-09-21), `operating-wsl2-on-windows` (2026-09-17), and `validating-experimental-evidence` (2026-09-25).

Restore only on an explicit request: move the complete directory back to `agents/skills/`, restore its catalog and vendor-ledger entry where applicable, then run `mise run link:skills` and the skill floor.

## Restored

`transcribing-media` was restored to `agents/skills/` on 2026-10-03 at the user's request.

`linting-sui-move` was restored and researched on 2026-10-14, then retired again after
the user questioned the need for an independent authored guide. Its source-review history
is preserved here. Nine official packages now own ordinary Sui source development.
BCS review knowledge remains in the existing soks position/ledger; pinned corrections and
deployment provenance live in [the official package integration notes](../../agents/skills/sui-move/LOCAL-NOTES.md).
The archived guide is historical evidence, not an active overlay. It has no vendor-ledger entry.

## 2026-10-06 absorbed-skill retirement

Retired after their worker and Jev implementations moved into `agents/routing-control/`; dispatch
and Jev now have the single entrypoint `agent-router`.

| Skill | First repository admission | Archived | Reason |
|---|---|---|---|
| [`driving-codex`](driving-codex/SKILL.md) | 2026-07-12 | 2026-10-06 | Absorbed by agent-router; the code lives in `agents/routing-control` |
| [`driving-claude`](driving-claude/SKILL.md) | 2026-07-23 | 2026-10-06 | Absorbed by agent-router; the code lives in `agents/routing-control` |
| [`driving-jev`](driving-jev/SKILL.md) | 2026-09-21 | 2026-10-06 | Absorbed by agent-router; the code lives in `agents/routing-control` |
