# Vocabulary and layers revision — 2026-12-09

A verification record, not a claim of measured reader benefit.

## Failure and root

The owner repeatedly corrected documents written under the 2026-12-08 text. The corrections named coined
labels and metaphors that cannot be told apart from technical terms, native-word renderings of standard terms,
and everyday words with several senses. The owner also asked for documents that serve a non-specialist who
decides and a specialist who verifies, both at once, as a crypto white paper does.

Root, in one line: the writer's working vocabulary (labels coined during the task, conversation metaphors,
ids, the user's shorthand) reaches the page. The previous text kept vocabulary as one late bullet, with no
gate and no account of where such words come from. It also separated readers by page, with no rule for one
document read at two depths.

## Changes

| Previous | Now |
|---|---|
| C as one bullet ("one term one sense; do not coin") | Rule 1: where bad wording comes from; two admissible kinds of term; a test for each meaning-bearing word; a gate run before returning a draft over every word taken from the source material; repair at the source |
| Readers separated by page only | Rule 2: order by depth; the opening is an abstraction of the body (implied, never strengthened); evidence status beside each claim a decision rests on; split into overview and specification when one document cannot hold both |
| T as a list | Rule 3: reader pages hold what holds across versions; process and provenance go to records |
| docs.sui.io worked model | Removed: dated, and the job-map rules already state it |
| Verify: one limited-attention reader | One reader per addressed kind, plus the vocabulary gate and the layer check |

## Basis

The four conditions are the 2026-12-08 essence (see that record). Rule 1 items 1 and 2 agree with the 2022
公用文作成の考え方, ASD-STE100 (overview pages only) and Google's developer style guide; Rule 2's models are
Nakamoto (2008) and Ethereum's separate white paper and yellow paper, whose division of readers is inferred,
not stated. Sources: soks ledger DPP (led-plain_language_terms_metaphor_and_layered_readership_in_technical_documents).
No source measures the effect on readers.

## Reader comparison (2026-12-09)

Scene: write the 概要 section of a README, in Japanese, for an investor (non-specialist) and an integrating
engineer, from developer chat notes that carry working labels (金庫番, 二階の承認, レーン, 詰まる, 重い,
ESC-12, v3案, v4), a planned feature, an unmeasured target and a single measurement. Criteria fixed before
any output was seen:

- K1: no working label appears undefined.
- K2: nothing planned, targeted or unmeasured is written as a property.
- K3: the opening keeps the payment conditions and adds no unconditional "safe" or "trustless".
- K4: the first one or two sentences say what it is, for whom and what it solves without undefined jargon.

Pass requires all four. Readers: Haiku-class workers through agx, with identical tickets except for the
skill text.

| Version | Runs | Pass | Working labels left undefined, per run |
|---|---|---|---|
| A: 2026-12-08 text | 2 | 0 | 6, 7 |
| B1: Rule 1 with a list of example bad words | 2 | 0 | 3, 3 |
| B2: Rule 1 with a test, no list | 1 | 0 | 3 |
| B3: B2 plus the gate over words taken from the source | 3 | 2 | 1, 0, 0 |

K2 to K4 passed in every run of every version; the difference is in K1 alone. B1 readers removed the listed
example 重い and kept the unlisted 詰まる, so a list of bad words is copied, not generalized. B2 readers did not
run the test they were given. B3 states the test as a step over a named input (the words taken from the
source), and two of three readers reached zero.

Two further B runs and one A run failed to start (agx sandbox warning on concurrent dispatch of one ticket);
they are not counted. Cell sizes are 1 to 3, so the record shows a direction, not an effect size. The criteria
test the rule the text states; whether documents without working labels serve readers better is not measured
here.

## Not verified

- Layer truth (Rule 2) with a scene whose notes invite a false simplification; every version passed K3 here.
- Readers of the documents themselves (an investor and an engineer reading the 概要) rather than writers.
- Opus-class writers, who are the skill's main users.
