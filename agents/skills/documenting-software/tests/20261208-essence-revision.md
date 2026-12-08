# Essence-based revision — 2026-12-08

A verification record, not a claim of measured reader benefit.

## Failure and correction

The previous body led with job-map navigation and then carried many rules whose source was not stated:
numeric page limits, a nesting depth, a coverage table, the order of headings. A reader of the description
alone got procedure (nesting, collapsing) before the principle. The owner asked for an essence-seeing of
software documentation first, then a complete revision, not piecemeal edits.

## Essence (provisional)

A document is good when the reader it is addressed to, doing what they came to do, finds what they need in the
right amount, reads it one way, and can check that it is true for the version, time and scope it states. Four
independent conditions: R addressed, F reachable, T true and bounded, C one reading. "The right amount" is not
a fifth: too little is an R failure, too much an F failure. Safety is part of the reader's job. What the author
promises third parties, product quality and hostile text are out of scope. Agents are readers with the same
four conditions and different entrances.

Basis: the corpus in `knowledge/` (Diátaxis, Google, Write the Docs, Good Docs, GitLab, Kubernetes, Django, MDN,
Rust, PEP, Nygard ADR, SemVer, Keep a Changelog; the cross-source classification v2 and the derivation verdicts;
the empirical studies of Robillard, Aghajani and Larios-Vargas), the Write the Docs principles page and the
Diátaxis workflow page read directly, the llms.txt proposal v2.1, and four docs.sui.io pages read 2026-12-08.
Counter-examples were taken over four rounds from a second session. Nobody checked the examples against their own
reading experience; the basis is organizations' recorded practice. The corpus is mostly English-language
open-source and large-vendor documentation; Japanese technical documents are not covered.

## Sorting of the old rules

| Old rule | Verdict |
|---|---|
| Navigate by the reader's job; titles by action | Kept (R, F); "by action" limited to tasks, a reference names its object |
| SoC: separate by maintenance owner | Kept as T's condition (one home), marked as the maintainer's classification |
| Limited-attention reader check | Kept (acceptance) |
| Page opening answers its job in two to four sentences | Kept without the numbers; added: the opening stands alone for entry by search |
| Nest at most two levels, collapsed by default | Dropped as a number: no source; "keep nesting shallow" |
| Reference shelf listed last | Kept (F), convention |
| Density table, size limits, paragraph four sentences | Moved to `page-load.md`, marked provisional [?]; one incident behind them |
| Figure tests | Kept as is (conditional) |
| Status versus provenance test | Kept (T) |
| Entry page "negative limits not first" | Replaced: a limit that would change the reader's choice opens the page (status test); position otherwise a convention. The derivation-verdict sok finds no source for a universal front-matter rule |
| Coverage by question and page; topic checklists | Kept as verification; checklists already marked provisional |
| F, E, T set checks and scripts | Kept unchanged |
| Review before rewriting | Kept, shortened |
| Revision evidence paragraph | Moved to the tests directory pointer |
| Page headings and their order per kind | New: `page-skeletons.md`, graded |
| Agents as readers | New, from llms.txt and the docs.sui.io observation; effect unmeasured |

## Checks

- `skill-check agents/skills/documenting-software`.
- The `scripts/` and their tests are unchanged.

## Reader comparison (2026-12-08)

Old text (A, the 251-line version saved before the revision) against the revised text (B). Haiku-low readers
through agx, ticket text identical across versions except the skill text, version hidden from the judge (a
second session) until the verdicts were fixed. Six cells (description only: front-page rewrite S1 and an
endpoint page S2; full body: S2, a retry-policy page S4, a review of a draft with undefined terms S5; long
context: S2), two runs per version per cell, 24 runs. Criteria were fixed before the outputs were seen.

| Cell | A | B |
|---|---|---|
| S1 description only (control) | 2/2 | 2/2 |
| S2 description only | 0/2 | 0/2 |
| S2 full body | 0/2 | 1/2 |
| S2 long context | 1/2 | 2/2 |
| S4 full body | 1/2 | 2/2 (two borderline counted as pass, fixed in advance; counted as fail, 0/2) |
| S5 full body | excluded: its criterion needed information the readers were not given | |

The rule fixed in advance (B above A in two of the changed scenes, no regression on the control) is met in
letter. The accurate record is "effect not detected": S2 is 1/6 against 3/6 (one-sided Fisher exact test,
p about 0.27), S4 reverses under the stricter borderline rule, and each cell has two runs. The long-context
scenario states the platform limit together with its reason, which makes it more salient than the other
scenes, so cells must not be compared across conditions. The S2
criterion tests whether the text conveys the rule "a limit that changes the reader's choice opens the page",
which is the rule with the weakest basis (a convention level, no source), so the test does not show that the
rule is right. Observed instead: the revised text moved readers in the intended direction on the rule it
states, and did not regress the control. Two attempts to run the full-body cells were refused by routing
because the ticket's head, which routing reads, held the long skill text; moving the scene and the acceptance
condition before the skill text fixed it, for both versions.

## Not verified

- A measure of the rule itself, with a criterion not defined by the rule. Two stages: writers of version A or
  B produce the same pages; separate reader agents, given a role (out of scope: on another platform; in scope:
  on the stated platform) and a budget of the first five sentences, decide to continue or stop. Measures: the
  rate of correct stops, the rate of wrong stops, sentences used before stopping. About 30 to 40 readers per
  group for a 0.3 difference; the result holds for agent readers only.
- The essence is provisional on three open points: whether agents need a condition outside R, F, T and C
  (a measurement question); the relative weight of the conditions (only "wrong is worse than missing" is
  stated, by one source); and whether the conditions hold for Japanese documents.
