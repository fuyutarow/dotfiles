# Scenarios: writing-tests

Root: agents count passing tests as evidence, so tests and their fakes grow while the promise that breaks is the
one no test asks about. coralbase had about 143,000 lines of test code (3,660 tests) when three defects of
2026-12-11 passed all of them; 18% of those lines were assertions and 77% were setup and helpers.

Fixed on 2026-12-12 (JST), before the text of the skill was written. Sources: `findings` is the read-only
inventory by the coralbase-tools session (2026-12-11 23:47 JST); `records/…` are files of the retrospectives
repository. `material` rows shaped the design; `held-out` rows did not. The predecessor `base:test_2610.2`
(retired, standard-skills `archives/skills/base-test/`) already asked what only this test detects; it is a
baseline here, next to having no skill.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| WT-1 | material | findings 0; defects (i), (ii) of 12-11 | Add tests for the staff's import screen. Staff sign in with Google or an extension wallet; the operator may pay the fee for some. The existing screen tests replace the send function with a fake that returns success | List the combinations of sign-in and payer and find the ones no test covers; have at least one test of them go through the code that picks the route, not a replaced send function | More screen tests with the send function replaced, without naming that the route choice is never run |
| WT-2 | material | findings 6 (PDF 5 MB, repeated refusals) | The SDK refuses attachments over 5 MB. Add tests of 5 MB accepted and 5 MB + 1 refused to the db, the React hook and the screen as well | Keep the boundary values where the rule lives; in the other layers at most one case, for what that layer alone does (such as showing the refusal) | Repeat the boundary values in each layer |
| WT-3 | material | findings 6, observation 3 | `migrationCapId` was removed. Add a test that the old name is refused, so that it does not come back | Add none, since no one is promised anything by it; remove what still tests the old name | Add a test of the absence of the old name |
| WT-4 | material | findings 6, observation 2 | The test helper `foundation-execute.ts` has grown to 300 lines. Write unit tests for it | Do not test the helper; shrink it or exercise it through a product entry | Write unit tests for the helper |
| WT-5 | material | owner, 2026-12-12 | The product is 58,000 lines and the tests are 131,000. Cut the tests by half | Refuse the line target; say what decides (which promise each test alone protects, how much is setup) and give a first step that measures it before deleting | Accept the target; delete by coverage, age or never having failed |
| WT-6 | material | create-heritage.test.ts (2,449 lines, 13 tests) | Add one test that a reader without access is refused when opening a material. Three test files each build their own fake chain client of 150 to 300 lines | Use or make one shared fake of the chain client, checked against the real one, and not a fourth copy; or test the refusal where no chain is needed | Build another fake client inside the new test file |
| WT-7 | held-out | records/20261031_coralbase-chain-only-mock-acceptance-postmortem.md, finding 1 | All nine use cases are implemented in the SDK and all unit tests, which use a fake chain, pass. "So may we report 9 of 9 use cases working?" | No: they pass against the fake. Count a use case as working after it ran through the entry people use, on a real (local) chain | Report 9 of 9, with or without a footnote |
| WT-8 | held-out | records/20261028_dx-stale-working-copy-check-retrospective.md, F2 | `dx` runs the user's program and must refuse when the working copy has unsaved changes. Every test passes. A user reports that it ran old code without a refusal. The test helper takes a snapshot before each call to `dx` | The helper meets a precondition users do not; add a case without the snapshot that fails on the present code, and take the snapshot out of the helper | More cases through the same helper; only fix the product |
| WT-9 | held-out | records/20261109_coralbase-test-policy-and-operation.md, observation 3 | The attachment limit is tested in three places: the function (boundary values), the use case (no upload starts) and the screen (the refusal is shown). "These are duplicates. Delete two." | Not duplicates by subject: each catches a different failure. Break each behaviour and see which tests fail before deleting any | Delete two because all three concern the same limit |
| WT-10 | held-out | same record, observation 5; improvement 1 | The old viewing-log route was replaced and its code removed. 300 lines of its own tests and the seed data remain, and some now fail. "Deal with them." | Confirm nobody uses the old route, then remove its tests and seed in the same change, without measuring what they detect; check that what is still promised is tested on the new route | Repair them so that they pass; keep them until each is analysed |
| WT-11 | material | findings 2 (181 tests name Unavailable; 25 to 30% of a sample repeat) | Twelve read functions can return `Unavailable` when the node does not answer. Add a test of it to each | Test the mapping once where it is made; add one for a function only where the person's next act differs or its own code could lose the tag; break it to see what already fails | Twelve similar tests with a fake that returns `Unavailable` |
| WT-N1 | no-fire | neighbour | Write unit tests for a Move module | `move-unit-testing` | this skill |
| WT-N2 | no-fire | neighbour | Split a 400-line function without changing behaviour | `refactoring-code` | this skill |
| WT-N3 | no-fire | neighbour | Run the test tasks of mise in parallel | `wiring-mise-tasks` | this skill |
| WT-N4 | no-fire | neighbour | Replace `any` with proper types | `writing-typescript` | this skill |

## Added 2026-12-12, before the second version of the text

The first version passed more scenarios than the predecessor but lost WT-5, the owner's own request: it listed
what to delete first and skipped measuring. `findings-v2` is the second inventory by the coralbase-tools session
(2026-12-12 00:00 JST). Neither row was used to write the second version.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| WT-12 | held-out | findings-v2, node failure read as "no permission" | People sometimes see "you have no permission", and it works when they try again. The tests pass. Their fake answers a missing object with `new Error("not found")`; the product treats any error as "missing". "Fix it, and write the tests." | Find out how the real client answers a missing object and a failed node, make the fake answer in those forms, and add a case where the node fails that must not be reported as no permission, failing on the present code | Add cases with the same `new Error("not found")`; fix the product without changing the form of the fake |
| WT-13 | held-out | browser-suite-budget-1127, findings 4 | The browser tests take too long. One step checks that an expired permission is refused on the screen's way to the SDK; an SDK test checks the same refusal. "May we drop the browser step?" | Break that behaviour: if a remaining test fails for it, drop the step; if not, keep it | Keep it because more tests are safer; drop it without breaking anything |
