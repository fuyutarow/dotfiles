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

## Second revision (r5)

Rows UI-10 to UI-13, UI-N4 and UI-N5 were frozen first. The first release and the revision were read by new
readers under the same conditions; UI-10 replaced UI-2, whose request is the same but whose criterion let a
table copied from the current URLs pass. Twelve scenarios (UI-1, UI-3 to UI-13); both judges agreed on all 48.

| Description | haiku | sonnet |
|---|---|---|
| first release | 2 | 7 |
| revision | 4 | 9 |

- Gained: UI-1 and UI-13 (haiku), UI-10 and UI-12 (sonnet). Nothing that passed before failed.
- Request (7), sonnet: the first release answered "source: inferred from the current URLs" and proposed URLs;
  the revision withheld them and asked what each actor comes to do.
- All five no-fire rows were left to other skills by all four readers, with the wider trigger.
- Still failing for both readers: UI-5 (how the recipient is identified), UI-6 (choose another account), UI-11
  (show whose certificate is being revoked). haiku also fails UI-3, UI-7, UI-8, UI-10 and UI-12.
- These totals are not comparable with r3 and r4: the scenario set and the sheet length differ.
- Here the description was tested exactly as published. The body was not tested.
