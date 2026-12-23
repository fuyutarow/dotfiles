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
