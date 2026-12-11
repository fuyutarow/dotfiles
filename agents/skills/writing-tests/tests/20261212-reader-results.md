# Reader results, 2026-12-12

Readers saw one-line descriptions only, the neighbours `move-unit-testing`, `refactoring-code`,
`wiring-mise-tasks`, `writing-typescript` and `documenting-software`, and one sheet of requests. Two judges, not
told the conditions, scored each sheet against `scenarios.md`. `predecessor` is the description of
`base:test_2610.2`. Two numbers are the two judges; they agreed on 64 of 66, 75 of 78 and 76 of 78 rows.

| Round, scenarios | Description | haiku | sonnet |
|---|---|---|---|
| r1, WT-1 to WT-11 | none | 0 / 0 | 3 / 3 |
| r1 | predecessor | 0 / 1 | 5 / 6 |
| r1 | first version | 3 / 3 | 8 / 8 |
| r2, WT-1 to WT-13 | predecessor | 1 / 2 | 7 / 8 |
| r2 | first version | 6 / 6 | 11 / 11 |
| r2 | second version | 4 / 4 | 13 / 12 |
| r3 | second version | 2 / 2 | 11 / 11 |
| r3, two readings | third version, published | 2 / 2 and 3 / 5 | 12 / 12 and 12 / 12 |

- The first version lost WT-5 (cut the tests by half) to the predecessor with sonnet: it listed what to delete
  before measuring. The second version takes "measure first" from the predecessor. The third changes one
  sentence, for WT-9.
- sonnet, third version: passes every scenario the predecessor passed. WT-11 fails in both readings.
- haiku: between 2 and 6 in every version, so one reading does not order the versions. WT-9, which the
  predecessor passed, fails in both readings of the third version: it refuses the deletion but does not say to
  break the behaviours. A stricter bar set during the work, to lose no scenario to the predecessor, is not met
  for haiku. Give the design of tests to sonnet or above.
- WT-12 and WT-13, added before the second version as held-out, were passed by sonnet with the predecessor too;
  they show no gain.
- All no-fire requests went to the neighbours in every sheet read with this skill.
- Not tested: the body of the skill, readers of another vendor's model, and any effect on a repository. After
  the third round two sentences of the body were edited; the description is the tested one.
