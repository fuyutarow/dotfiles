# Page skeletons by kind

**Read when:** choosing the headings and their order for a page, or reviewing them. Headings follow from the
reader's job (R) and from reaching the part they need (F); nothing here is a required list. Diátaxis itself says
not to impose a structure: improve each unit against the reader's need and the structure forms from inside, and
do not create empty sections to fill.

**Grades:** [P] principle: three or more independent organizations state it (XS-P in the corpus). [C] convention:
one source's template or guide; adapt it. [?] a house default with no source.

## Rules that follow from the conditions

- A heading is the reader's word for the job or the question, so a reader can match it to what they are looking
  for (R, F). Keep it descriptive and concise; a link's text names its target, never "click here" [C: Write the
  Docs, Skimmable].
- Order headings in the order the reader goes: what it is, what is needed first, the steps, the check, what
  next [P: a numbered step list after the purpose, three organizations].
- Name by page kind. A task or quickstart names the job as an action ("Install the CLI"). A reference names its
  object or attribute ("Request schema"). A decision names its question or the record's parts. Do not apply
  "verb phrase" to every page.
- A paragraph and a list item open with the identifiable concept [C: Write the Docs]; the opening of an API item is
  a one-sentence summary [P: four organizations].
- Headings do not skip levels [C: MDN]. Sentence case is a house choice [C: MDN].
- A kind's skeleton is optional by section: the Good Docs guides say sections may be reordered and removed, and
  a quickstart need not have an install section. A section count describes a template, not a target.

## Skeletons

| Kind | Headings, in order | Grade |
|---|---|---|
| Quickstart | Overview (the primary feature) / Before you start / Install (optional) / Part 1: the task, with numbered steps / Next steps | [C], numbered steps [P] |
| How-to (task) | Overview (the task) / Before you start / the task, ordered steps, sub-tasks as sub-headings / See also | [C], steps [P] |
| Concept | A definition first / Background (optional) / Use cases / Comparison (optional) / Related | [C]; summary first [P] |
| Reference | What the list is / a structured table or entries of one shape / Commands (optional) | [C]; scannable entries [P] |
| API reference | Overview: base URL, authorization, version, pagination, rate limiting, status codes, errors. Per resource: data model, example, endpoints. Per endpoint: description, authorization, request schema, request example, response schema, response example | [C] |
| README | What it is and who it is for / Install / Run (the first success) / Where to go next / Contribute / Get help (drop what does not apply) | [C], adapted from the Good Docs README template |
| Decision record | Context / Decision / Reasons and alternatives / Consequences / Status / Open questions | [P: three lineages]; lineage detail in `decision-record-layouts.md` |
| Change record | Per version, newest first, under a version heading or date, in the declared categories | [P: three organizations]; grammar in `changelog-and-commit-grammars.md` |

The four reader needs behind the first four kinds (learn, perform, look up, understand) are Diátaxis's tutorial,
how-to, reference and explanation. Other sources name the kinds differently; see `process-and-checks.md`.
Whether two names are one kind is not stated by the sources, so state the names you use.

## Not derived

- A fixed list of headings per kind, or a number of headings (Good Docs counts describe its templates only).
- A maximum depth or count of headings: [?] (see `page-load.md`).
- A required "Terms of use", "Logo and badges" or "Table of contents" section.
