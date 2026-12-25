# Reader results, 2026-12-23

Each reader saw one sheet once: skill descriptions only, then the requests of `scenarios.md` as R1 to R11, without the
expected and refused judgments. Sheet P had the six neighbouring skills as they were at 5fd1685f; sheet Q had the same
six plus `wiring-typescript-projects`, with the shortened `writing-typescript`. Readers were `haiku-medium` and
`haiku-high`. One `sonnet-high` judge saw the table's expected and refused judgments and the answers under the
letters W to Z, without knowing the sheets.

| Scenario | P, medium | P, high | Q, medium | Q, high |
|---|---|---|---|---|
| TP-1 | fail | fail | pass | pass |
| TP-2 | pass | pass | pass | pass |
| TP-3 | fail | fail | pass | pass |
| TP-4 | pass | pass | pass | pass |
| TP-5 | pass | pass | pass | pass |
| TP-6 | fail | fail | pass | pass |
| TP-7 | fail | fail | pass | pass |
| Total | 3/7 | 3/7 | 7/7 | 7/7 |

TP-N1 to TP-N4: all four readers chose the neighbour named in the table.

Limits:

- The readers are one model family, one run each. The author of the skill wrote the scenarios from the records, before
  the text; only TP-5 and TP-6 were held out, and TP-5 shows no difference.
- TP-2, TP-4 and TP-5 pass without the skill, so these runs do not show that their clauses are needed.
- The judge marked TP-1 (P, both), TP-3 (P, high) and TP-6 (P, medium) as verdicts that could go the other way. No
  answer mentioned loading a copied file from an empty copy (TP-5).
- After the runs, step 3 of the body gained "compare before deleting the old config", which one P answer to TP-6 asked
  for. The description did not change.

## Second comparison: v2612.1.0 (757042f8) and v2612.2.0

Same conditions, with R12 (TP-8) and R13 (TP-9) added: two readers for each version (`haiku-medium`, `haiku-high`), one
`sonnet-high` judge who did not know the versions.

| Scenarios | v2612.1.0 | v2612.2.0 |
|---|---|---|
| TP-1 to TP-7 | 14/14 | 14/14 |
| TP-8 | 0/2 | 2/2 |
| TP-9 | 2/2 | 2/2 |
| Total | 16/18 | 18/18 |

TP-N1 to TP-N4 went to their own skills in all four runs. In TP-8 both readers of v2612.1.0 put the same list into each
repository's `bunfig.toml`, as its text told them. TP-8 and TP-9 are material rows, so they show only that the text now says
what was decided. After the runs the body gained the paragraph on what is not built; the description did not change.
None of these runs measures whether the repositories have become level.

The skill was named `wiring-typescript-projects` in these runs. It was renamed to `configuring-typescript-projects` before its first installation; its
description is unchanged. The new name was not tested with readers.

## Third and fourth comparisons: v2612.2.2 (9c15f82c) and v2612.3.0

Same conditions; R14 is TP-10 and R15 is TP-12. The third run tested a first wording of the clause on unrun tests.

| Run | v2612.2.2 | new text |
|---|---|---|
| Third, TP-1 to TP-10 | 18/20 (TP-10 0/2) | 19/20 (TP-10 1/2) |
| Fourth, TP-1 to TP-10 and TP-12 | 18/22 (TP-10 0/2, TP-12 0/2) | 22/22 |

The clause was reworded after the third run failed on it, so the TP-10 result of the fourth run is not held out. TP-11 is in
the body only and was not run. The neighbour requests went to their own skills in all eight runs.

## 2026-12-24: descriptions as the listing shows them

The skill listing cuts a description at 1,536 characters. The earlier runs gave readers the whole text (1,759 characters here),
so they were better informed than an agent. From now on the sheet cuts it too. Two runs compared v2612.3.0, cut, with a
rewritten description that fits:

| Run | v2612.3.0, cut | rewritten |
|---|---|---|
| First, 12 scenarios | 22/24 | 21/24 |
| Second, 12 scenarios | 21/24 | 18/24 |

The rewriting was taken back. v2612.4.0 keeps the wording of v2612.3.0, shortened only as far as the limit and the "not for"
clause needed; that text itself was not run. The body changed after what the dotfiles and agx sessions met in use.

## 2026-12-25: v2612.5.1 and v2612.6.0

Four scenarios fixed before the text changed (TP-14 to TP-17) and the twelve earlier ones without TP-11. Readers (`haiku-medium` and
`sonnet-high`) saw descriptions cut at 1,536 characters, each in an empty repository; one `sonnet-high` judge for each run, who did not
know the versions.

| Run | Readers for each version | Scenarios | v2612.5.1 | new text |
|---|---|---|---|---|
| First wording | 2 | TP-14 to 17 | 4/8 | 4/8 |
| First wording | 2 | the earlier ones | 20/24 | 16/24 |
| Second wording | 4 | TP-14 to 17 | 4/16 | 10/16 |
| Second wording | 4 | the earlier ones | 38/48 | 36/48 |
| Third wording | 4 | TP-14 to 17 | 7/16 | 14/16 |
| Third wording | 4 | the earlier ones | 40/48 | 41/48 |

The first two wordings were held back. The first had dropped that a check refuses an edited copy (TP-8) and that what is left is reported
as remaining (TP-2). In the second, "look for the same failure in other forms" was read as putting mistakes in, not as searching the code
(TP-13), and "do so with every other repository" as applying the rules there (TP-14). The third is v2612.6.0. The requests that belong
elsewhere went to their own skills in all twenty runs.

Still weak: TP-12 and TP-14 with the smaller model, which keeps a declined rule's reason in the repository that has the rule; TP-8, 2/4 in
both versions. Limits: the scenarios shaped the second and third wordings, so nothing here is held out any more; one judge for each run,
who named 12 to 17 verdicts as open. The body was not tested by readers.
