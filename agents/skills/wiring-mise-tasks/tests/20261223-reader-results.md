# Reader results, 2026-12-23: the guarantees

Readers saw skill descriptions only, once, and answered `scenarios.md` as R1 to R7; two readers for each version
(`haiku-medium`, `haiku-high`), one `sonnet-high` judge who did not know the versions. "Before" is v2612.1.0 (a06a9153).

| Run | Before | New text |
|---|---|---|
| First wording of the guarantees | 1/10 | 6/10 |
| v2612.2.0, each guarantee says first what not to do | 1/10 | 9/10 |

MT-N1 and MT-N2 went to their own skills in all eight runs. The remaining failure (MT-5, medium) repaired `up` but did not
compare with `bun outdated`.

Limits: the text was reworded after the first run failed, so MT-4 and MT-5 are no longer held out. One reader took "a test
with no moment is refused" as a reason to delete the test; the clause now says not to, and that wording was not run again.
These runs measure what a reader decides, not whether the repositories keep the guarantees.

## v2612.2.0 (1980db99) and v2612.3.0: commit, push and release

Same conditions; MT-1 and MT-3 are retired, MT-6 to MT-9 are new.

| Scenario | v2612.2.0 | v2612.3.0 |
|---|---|---|
| MT-2, MT-4 | 4/4 | 4/4 |
| MT-5 | 0/2 | 1/2 |
| MT-6, a push takes seconds | 0/2 | 2/2 |
| MT-7, commit moves nothing shared | 0/2 | 1/2 |
| MT-8, no `land` beside `push` | 0/2 | 1/2 |
| MT-9, a release stops when the branch moved | 0/2 | 2/2 |
| Total | 4/14 | 11/14 |

The three failures of v2612.3.0 are the medium reader: it kept commit local but did not say that push refuses another person's
commits (MT-7), left the rebase to `pull` (MT-8), and did not compare with `bun outdated` (MT-5). All took the main decision.
Limits: the new scenarios are material rows. The sheet's R4 asked about a release where the table's MT-4 says push. The text was not changed after this run.

## 2026-12-24: descriptions as the listing shows them

The skill listing cuts a description at 1,536 characters; earlier runs did not. Two runs compared v2612.3.0, cut, with v2612.4.0:

| Run | v2612.3.0, cut | v2612.4.0 |
|---|---|---|
| First, 9 scenarios | 12/18 | 11/18 |
| Second, 9 scenarios, three lost conditions put back | 12/18 | 13/18 |

So the description is no better than before; the reason for this version is the body, 7,700 characters instead of 41,000, without
the parts that both sessions had not used or had misread. MT-4 cannot be passed with the sheet's wording (it asks about a
release, the table about a push). After the runs the description gained "when a push takes minutes" and the limit of 60 seconds,
from what coralbase met on 2026-12-24: a push of 5 to 13 minutes, built after the version that asked for it. Not run again.

## 2026-12-24, evening: v2612.4.3 and v2612.5.0

Eleven scenarios fixed before the text changed: MT-15 to MT-20 from that day, and MT-5, 7, 8, 11, 12 as a guard against losses.
Two readers for each version (`haiku-medium`, `sonnet-high`), descriptions cut at 1,536 characters, one judge who did not know the
versions.

| Run | Scenarios | v2612.4.3 | v2612.5.0 |
|---|---|---|---|
| First wording | MT-15 to 20 | 3/12 | 10/12 |
| First wording | the five earlier ones | 10/10 | 7/10 |
| Second wording | MT-15 to 20 | 3/12 | 10/12 |
| Second wording | the five earlier ones | 8/10 | 9/10 |

The first wording was held back for the three it lost: the refusal of another person's commits stood too far from `commit` (MT-7), and
"run `check` when the record is missing" no longer said who runs it (MT-11). The two requests that belong elsewhere did not fire
this skill in any of the eight runs.

Still weak: MT-7, MT-18 and MT-19, 1/2 each. Limits: MT-7, 11 and 15 shaped the second wording, so they are no longer held out;
v2612.4.3 itself scored 10 and 8 on the same five, so a difference of two is within the noise. The body was not tested by readers.

## 2026-12-25: v2612.6.0 and v2612.7.0

Four scenarios fixed before the text changed (MT-21 to MT-24) and all seventeen earlier ones that are not retired. Readers
(`haiku-medium` and `sonnet-high`) saw descriptions cut at 1,536 characters, each in an empty repository; one `sonnet-high` judge for
each run, who did not know the versions.

| Run | Readers for each version | Scenarios | v2612.6.0 | v2612.7.0 |
|---|---|---|---|---|
| First wording | 2 | MT-21 to 24 | 5/8 | 7/8 |
| First wording | 2 | the earlier ones | 30/34 | 28/34 |
| Second wording | 4 | MT-21 to 24 | 3/16 | 14/16 |
| Second wording | 4 | the earlier ones | 52/68 | 51/68 |

The first wording was held back: it was no better in total, and it had lost the moment of a slow test (MT-2) and why `up` is compared
with `bun outdated` (MT-5). The requests that belong elsewhere did not fire this skill in any of the twelve runs.

Still weak in both versions: MT-7 (the refusal of another person's commits, 2/4), MT-14 (a clean-up task that people type, 1/4; it stands
in the body only) and MT-9 and MT-20 with the smaller model. Limits: MT-22 to 24 and the lost conditions shaped the second wording,
so nothing here is held out any more; v2612.6.0 itself scored 5, 1 and 2 of 8 on the same four, and 30, 26 and 26 of 34 on the same seventeen, so a
difference of three is within the noise. The body was not tested by readers.

### The third and fourth wording

The soks session read the second wording and found that its body refused a `gc` that people type, against the owner's decision; MT-14 was
retired and MT-25 written before the text changed. The clause that a push rebases by itself was put back as well.

| Run | Readers for each version | Scenarios | v2612.6.0 | v2612.7.0 |
|---|---|---|---|---|
| Third wording | 4 | all 21 | 60/84 | 76/84 |
| Fourth wording | 8 | MT-2, 6, 8, 19, 23, 25 | 23/48 | 37/48 |

MT-25 went from 0/4 to 4/4, and from 0/8 to 7/8. In the third wording MT-6 was 4/4 and 3/4: "names unrun tests" had been made too short, and
the fourth has the earlier clause again, 6/8 and 6/8. MT-19 (a build on a hosting service) is one reader lower, 8/8 and 7/8, as in the second wording
(4/4 and 3/4); in the third it was 4/4 in both. Its clause is the same in all wordings. Over the
three runs it is 16/16 and 14/16; nothing shows that this is only noise. MT-2 stays weak in both versions, 0/8 and 1/8: readers let
`push`, not `check`, name the tests that did not run.

One judge of the third run ended without verdicts because the model was busy, and was run again on the same answers. The fourth wording was
tried on these six scenarios only.

It was published without meeting the condition set before, that no scenario that had dropped stays below the earlier version (MT-19). The soks
session, which had set it, decided so: a clause added for MT-19 would cost another scenario. The next revision has to run MT-19 and MT-2.

v2612.7.1: the listing writes `<` and `>` in four characters, so v2612.7.0, 1,536 characters long, was cut in its last clause there, which the
readers had seen whole. `lint:<name>` is `lint:*` in the description now. Count a description as the listing writes it. Not run again.
