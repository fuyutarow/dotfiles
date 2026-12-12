---
name: documenting-software
description: >-
  Writes and reviews software docs (README, guides, API docs, specs, ADRs, white papers) for specialist
  and non-specialist readers alike. (1) Vocabulary: every term is the field's standard term or a project
  name defined at first use; no metaphor, coined word or working label from the task names a concept.
  Before returning a draft, list every word taken from the source material and replace each one a reader
  who never saw that material could not pin down. (2) Layers: open with the claim in standard terms the
  least specialized reader can follow, then the precise statement; the opening never changes or
  strengthens what the body states, and each claim a decision rests on carries its evidence status
  (proven, measured, designed, planned, assumed). (3) Durable homes: reader pages state purpose,
  guarantees, contracts and reasons; process and provenance go to linked records.
---

# Documenting software

Instructions written for agents (AGENTS.md, skills, runbooks an agent follows) name the operations the agent must never run without a person, and show what success and failure look like in the tool's output.

Own what each addressed reader can do, and can trust, after reading.

## What makes a document good

| | Condition | Fails when (example) |
|---|---|---|
| R | **Addressed**: a named reader, what they already know, and the job they came for, done correctly and safely | tutorial and how-to mixed so neither need is met; a page nobody is addressed by; an example with an unsafe default |
| F | **Reachable**: from an entrance (navigation, search, index, the opening) to the part they need | the feature is documented but nobody finds it; the contract is buried under history |
| T | **True and bounded**: true, with version, time, scope, requirement strength and evidence status shown | an outdated page; a planned property written as a present one; a simplification that does not say what it leaves out |
| C | **One reading**: each sentence has one reading for every addressed reader | a coined label; a metaphor used as a name; one name for two things; unstated requirement strength |

Each condition is independent: remove one and a good document stops being good. Too little fails R, too much
fails F. Out of scope: the quality of the product and what the author promises to whom; those belong to
design and policy. The conditions come from published practice (Diátaxis, Write the Docs, Google, GitLab,
Kubernetes, Django, Rust, Nygard ADR, SemVer, plain-language standards) and empirical studies of developer
reports; none measures reader effect, so they are provisional. A rule below that follows from none of them
is marked as a house default.

## Rule 1. Vocabulary (C)

**Where bad wording comes from.** While working, a writer names things for itself: labels for ideas raised
in the conversation, a metaphor that helped a discussion, ids and slugs of tickets and records, the user's
shorthand, a native-language rendering invented for an English term. Each label is defined only in a context
the reader does not have; after a context compaction, not even the writer has it. Copying it into a document
hands the reader an undefined term that looks like a technical one.

1. A term in a reader document is either (a) a standard term of the field, in the form the field's
   references use (in Japanese, the established translation or the original term, never a new native-word
   rendering), or (b) a project name, defined once at first use and in the glossary. Nothing else names a
   concept. Do not coin a term where a standard one exists.
2. Test every word that carries meaning, not a list of bad words: could a reader who never saw the source
   material (conversation, notes, tickets, code) say exactly what it refers to and check it? If not, replace
   it. This catches a metaphor used as a name, a loose verb for a behavior (stuck, heavy, breaks), an internal
   plan or unreleased version name (v3 plan), a decision id, and a nickname for a component. Replace a loose
   word by the condition and the effect ("if one case is not paid out, later cases of the same client wait");
   replace a plan name by what will change and its status ("planned, not implemented"). An analogy may stand
   beside a defined term as a marked aid that says where it fails.
3. If a sentence cannot be written without the working label, the concept is not yet identified. Find its
   standard term, or define it by what it is and what it is not, before writing.
4. Gate, run before returning any draft: list every word and phrase you took from the source material
   (notes, conversation, tickets, code comments), apply the test in item 2 to each, and replace, define or
   delete each that fails. Write the list with its resolutions in your working notes, not in the document.
   Zero unresolved is the gate. `scripts/term-scan.ts` lists glossary use and name variants in a set.
5. When existing text, code, a prior document or the request itself carries such a word, do not reuse it.
   Find where it was introduced and repair it there: the glossary entry, the identifier, or a note to the
   document's owner. Agents read literally and do not ask back, so one undefined label spreads to every
   document derived from it.

The 2022 公用文作成の考え方 (rephrase, explain, or keep and explain a technical term; avoid words with a different
everyday sense), ASD-STE100 (one word, one meaning) and Google's style guide (no idioms or slang; define a
term not broadly understood at first use) agree on items 1 and 2; soks ledger DPP holds the sources. The
gate in item 4 is from reader tests (`tests/20261209-vocabulary-layers-revision.md`).

One sense and one name per term across the set. Sentence wording, Japanese technical prose included, belongs to
`linting-prose`; notation decisions live in the repository's prh dictionary.

## Rule 2. Layers for readers of different expertise (R, T)

Name each reader by the decision or action they take with the document: an investor decides whether to fund,
an integrator whether the contract fits, an operator how to run it, an auditor whether a guarantee holds.

1. Order each document and each section by depth. The opening states the problem, the claim and its evidence
   status in standard terms the least specialized addressed reader can follow. The body gives the
   definitions, assumptions, mechanism and the proof or measurement. Appendices hold derivations and data.
   Model: a research paper's abstract, or Nakamoto's Bitcoin paper (2008), whose abstract states the problem
   and the mechanism in a few sentences of standard terms and whose sections give the construction and the
   calculation.
2. Plain is not loose. The opening is an abstraction of the body: it omits detail; it never substitutes a
   different claim, rounds a bound into a promise, or drops a condition that would change the reader's
   decision. Test: each opening sentence is implied by a body statement you can cite. A reader who stops
   after any opening holds no false belief.
3. Beside each claim a decision rests on, state its evidence status: proven (where), measured (setup and
   result), designed but unmeasured, planned, or assumed. An intended benefit, a projection or a target is
   never written as a property. Name the comparison a claim of advantage is made against; invent none.
4. When the layers no longer fit one document, split by reader and keep one source of truth: a white paper
   for the design and its reasons, a specification for implementers (Ethereum publishes both; the division of
   readers is inferred, the documents do not state it). The overview links into the specification and states
   nothing it contradicts.

## Rule 3. Durable homes (T)

Reader pages state what holds across versions: purpose, guarantees, interface contracts, the reasons for a
design, and its limits. These change rarely, so the page stays true. Process history, who checked what and
when, run ids, hashes, commit references and snapshots of the current mechanism go to records linked from
the claim that needs them.

- Status versus provenance: a status that would change the reader's choice (unverified, undecided,
  unimplemented, planned, deprecated, one platform only) stays on the reader page beside the claim it
  qualifies. Who checked what is provenance and goes to a record. Test: would the reader choose
  differently if they knew?
- Each fact has one maintained home. A reader page may restate a fact on its reader's path if it links to
  the home or is generated from it; the same fact is never maintained in two sources
  (`references/set-checks.md`).
- State version, time, scope and requirement strength wherever they change what a reader does
  (`references/normative-language.md`). A wrong page is worse than a missing one (Write the Docs); prefer
  wording that does not depend on a version number. A superseded record stays, marked.

Separate homes by owner and reason to change; this table is the maintainer's classification and never
becomes navigation.

| Statement answers | Maintained home |
|---|---|
| What must users rely on? | Requirements or interface contract: inputs, outcomes, effects, refusals, limits |
| How does it work, and why this design? | Architecture and decision records: responsibilities, flow, alternatives, consequences |
| How is this mechanism implemented? | Implementation design or a focused decision record |
| How must contributors write and check code? | Contributor guidance with the check that enforces it |
| What changed, or who observed what and when? | Change, audit or issue record, linked from the claim |

## Navigation and pages (R, F)

1. For each reader, write the jobs in order (start, try, decide or build, run, look up) and build the table
   of contents from them. An entry named for a layer, package, page kind or record type is a defect. Start
   from the job map, not from the existing pages.
2. A sequence of actions is a numbered path of pages titled by the action and ending with the next step. A
   choice is a page whose opening answers it and whose table compares options by what each is and when to use
   it. A reference names its object.
3. Each page's first sentences say what it is, for whom and what it answers, without relying on the page
   before it (readers enter by search). Send a reader who lacks a prerequisite to it first. One primary
   question per page; a second is a link. Where a mechanism has states, order, branches or an enforcement
   boundary, give a state list, a sequence or a figure, not a chain of arrows in prose.
4. A page that serves no job stays off navigation, on a reference shelf listed last. A missing step is
   written. Headings per page kind: `references/page-skeletons.md`.

Agents are readers with other entrances: they enter by search or an index, read limited text, read
literally and may know an older version. Give a small index, plain-text pages at stable addresses and
descriptive link text; mark which statements instruct and with what strength; show where behavior differs
from older versions.

## Review

Check vocabulary and layers first: list the undefined and non-standard terms, and every opening sentence the
body does not imply. Then walk one concrete input through the document and show where the reader must guess
how it works, why, or whether a case is supported. Separate a contradiction between statements, a missing
explanation, a choice the contract leaves open, and an implementation observation not checked against the
contract. Lead each finding with the blocked decision, the location, the consequence and the acceptance
condition. Repair the explanation or the order instead of adding disclaimers. Invent no authority, rationale,
measurement or requirement to fill a gap.

## Verify

1. Vocabulary gate: zero unresolved terms (Rule 1, item 4).
2. Layer check: each opening sentence cites the body statement that implies it.
3. Limited-attention readers, one per addressed kind, independent of the writer. The least specialized
   reader, given only the openings, must state what it is, for whom, what it claims and what is not yet
   established. The specialist, given the body, must find no opening statement the body does not support.
   The navigation reader, given the navigation and the openings, must name where to start and where to go
   next. Pass only without guessing.
4. Multi-page sets: a question-by-page table (no question without a page, no page answering none), then the
   set checks F, E and T in `references/set-checks.md` with `scripts/fact-scan.ts`,
   `scripts/fact-judgments.ts` and `scripts/term-scan.ts`. These test consistency, not readership.

## Conditional sources and owners

Revision evidence: `tests/20261112-revision.md`, `tests/20261208-essence-revision.md`,
`tests/20261209-vocabulary-layers-revision.md`. In references, XS-S is a structural pattern, XS-D doctrine,
XS-P an inferred principle candidate and XS-C a scoped convention; none is automatically a rule.

| Read | When |
|---|---|
| `references/page-skeletons.md` | Choosing or reviewing headings and their order |
| `references/page-load.md` | Publishing a multi-page set: provisional size limits and the density table |
| `references/figure-tests.md` | The set has figures |
| `references/set-checks.md` | A multi-page set is about to be called complete |
| `references/topic-checklists.md` | The second coverage route of a multi-page set |
| `references/normative-language.md` | Requirement levels, keyword marking, extension naming |
| `references/process-and-checks.md` | Kind names across sources, checks, cadence |
| `references/decision-record-layouts.md` | A named ADR, RFC or PEP lineage and its status set |
| `references/api-doc-comments.md` | Rust, Python or Go API comments |
| `references/repository-documents.md` | Repository document placement |
| `references/changelog-and-commit-grammars.md` | A declared change or commit grammar |
| `references/house-style-guides.md` | The project adopts a named ecosystem guide |
| `references/standards-scope.md` | A claim about ISO/IEC/IEEE standards |

Source conventions apply only in their ecosystem; do not turn a template into a standard. Other owners:
adoption pages `growing-oss-adoption`; version semantics `designing-version-schemes`; memos
`issuing-technical-memoranda`; research documents `governing-research-documentation`; CLI contracts
`designing-cli-contracts`; relocation and section order `structuring-documents`; docs build and CI
`wiring-repositories`, `wiring-mise-tasks`; skill changes `base-skill`.
