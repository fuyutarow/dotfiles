# Page load limits and the density table

**Read when:** a multi-page set is about to be published. Not read for a single page or a review.

**Status: provisional, house defaults [?].** No source states these numbers and no study measures them. The one
observation behind them is a reviewer's 9,000-character page (body and tables together) that failed to be
read for its job; that incident motivated the totals, and it does not measure their values. Change a limit by
evidence, not per page. The principle they serve, one reader question per page and nothing buried (F), is in
SKILL.md.

## Measure before publishing

Measure the final draft of every page and include the measurements in the output as a density table: page, page
kind (prose or reference), primary question, body characters, total table rows, headings, figures, largest table
(columns x rows), most sentences in one cell, most sentences in one paragraph. Body characters count the page's
text outside front matter and code blocks, tables included. Any value over its kind's limit is split, merged or
rewritten, then measured again. Report the final values, not the first draft. A page has exactly one kind,
declared in the table; change a limit by changing the kind's rule here, not by a reason written on one page.

- **Question**: one primary reader question per page; a second is answered by a link.
- **Paragraph** (both kinds): at most four sentences and one claim; split a paragraph that mixes a mechanism
  step with a condition or exception.
- **Figure**: where a mechanism has states, ordering, branching, concept relations or an enforcement boundary,
  give a state list, sequence or figure. A chain of arrows in prose does not replace it. Each figure passes the
  four tests in `figure-tests.md`, loaded only when the set has figures.

| Page kind | Body characters | Total table rows | Headings | Largest table | Cell |
|---|---|---|---|---|---|
| Prose (guide, concept, architecture) | At most 4,000 | At most 24 (two 12-row tables); split by reader question | At most 8 | At most six columns and twelve rows | At most two sentences; move a longer explanation below the table or to a linked page |
| Reference (API, field, option, error and status-code lookup) | At most 12,000 | Unbounded | At most 20 | At most six columns; one table per object or reader question, never a whole data model | One sentence |

## Provenance stays off reader pages

Provenance stays on record pages: audit and review history, run IDs, hashes, commit references, open-question
logs, design comparisons, negotiation points and first-person narration of who checked what and when. Link the
record from the claim that needs it; do not copy its entries into the page. A status the reader must know
(unverified, undecided, unimplemented, planned) stays on the reader page; see "status versus provenance" in
SKILL.md.
