# Reader results, 2026-12-11

Readers saw a list of skill descriptions only, never a body, and answered 12 requests on one sheet. Two
judges scored anonymous sheets against `scenarios.md`, with the skill names removed. All models are Claude
(haiku-medium, sonnet-high), so this is one model lineage. Score: scenarios passed out of UI-1 to UI-9; two
numbers are the two judges. Judges were told to fail when in doubt.

| Round | Description | haiku | sonnet |
|---|---|---|---|
| r3 | none | 0, 0 | 1, 1 |
| r3 | first version | 2, 2 | 6, 5 |
| r4 (rescored) | none | not run | 1, 1 |
| r4 (rescored) | first version | 2, 3 | not rescored |
| r4 | second version | 3, 5 | 7, 6 |

No scenario that passed without the skill failed with it. UI-N1 to UI-N3 were routed correctly by every
reader in r3.

- The first version was written after one earlier sheet showed UI-2 failing; the second after the r3 scores.
  Results on those scenarios are therefore not held-out evidence.
- Still failing with the second version: UI-5 (ask how the recipient is identified) and UI-6 (bound the wait,
  choose another account) for both readers; UI-1 and UI-7 for haiku.
- The published description differs from the second version by the removal of the word "pages", to fit 1,024
  characters. That edit was not tested.
