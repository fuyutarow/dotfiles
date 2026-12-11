---
name: writing-tests
description: >-
  Use before adding, changing or deleting tests, fakes or fixtures, or calling something working because tests
  pass. A test fails when a named promise breaks; its expected value comes from outside the product. (1) List
  real combinations: who, entry, signing, payer, result or refusal; test the empty ones. (2) Before adding, break
  the promise: if a test at the public entry fails, add none. For a bug, see it fail on unfixed code. (3) Test a
  rule's boundary values once, where it lives; elsewhere one case, for what it alone does. (4) One shared
  fake per external system, checked against the real one; no fake or helper decides what product or user must
  (payer, ids, preconditions). Working means run at the real entry. (5) To cut, measure first: setup apart
  from assertions. No line target. Two tests alike: break what each guards; delete one only if
  the other fails too. A removed promise nobody uses takes its tests along; move what is still promised. No tests of removed
  names or test helpers. Not Move, refactoring.
---

# Writing tests

The purpose of this skill: for every test, be able to say what would go unnoticed if it were gone. Promises are
the results and refusals of usecases (`base-usecase-grounding`, UGP); a test that no usecase reaches has no
reason to exist, although every test is its own entry point and no dead-code tool will report it.

The failure it prevents is counting passes as evidence. A pass says something only if a broken product would
have failed. Adding feels safe and deleting feels dangerous, so test code grows while the promise that breaks
is the one no test asks about.

What makes a test: it can fail, its expectation has a ground of its own, and someone loses something when it
fails. Among tests it also has to be the only one that notices.

| Missing | What happens |
|---|---|
| a ground of its own | it passes although the product is broken: the fake or the copy makes the same mistake |
| a promise | it fails although nothing is broken |
| the power to fail | it always passes |
| being the only one | the same news arrives many times |

## 1. Adding

1. Write the combinations as rows: actor, entry, means of signing, payer, result or refusal. Mark which have a
   test that goes through the code choosing between them. Start from the unmarked ones. A count per refusal
   tag hides them.
2. Name the promise and break it in the product. If a test that observes the public entry fails, stop. A test
   that fails only because it looks at a fake does not count. For a defect, see the new test fail on the code
   before the fix.
3. Put all boundary values at the place that holds the rule, as a table of values without external calls.
   Extract the rule for this only if two entries use it or it changes on its own. In other layers write one
   case for what that layer alone does: no upload starts, the refusal is shown.
4. Report one line per added test: the promise, how it was broken, which existing tests noticed (none).

## 2. Fakes and setup

Most test code is setup, and the defects that pass the tests sit in the setup.

- Prefer the real thing when it is fast and repeatable. Otherwise one fake per external system, shared; never
  assemble one inside a test file. Run the same cases against the fake and the real system.
- A fake answers as the external system does, failures included: take the forms from the real client, and keep
  "missing" apart from "did not answer". It does not decide who pays, which id is assigned or that the
  caller prepared the state: that is what the test should find out.
- If the real system cannot be automated (an external sign-in), write that down and name the person and the
  steps that check it by hand.
- Do not copy a product rule into a test, and do not test test helpers. Make the helper smaller.

## 3. Removing

- Asked for fewer lines: refuse the number and measure before deleting anything. Count setup, helpers and
  assertions apart, and the copies of each fake. Merge copied setup first; that removes no question.
- The promise is gone: confirm nobody uses it, move what is still promised to the new path, then remove its
  tests, fixtures and seed data in the same change. Do not measure what they detect, and do not replace them by
  a test that the old name is absent.
- The promise stays and two tests look alike: the same subject is not the same failure. Break each behaviour
  and delete only a test whose failures another test at the public entry also reports.
- A rewrite that changes nothing visible makes a test fail: do not adjust the test. Delete it, or move it to
  the public entry.
- Never having failed, and coverage, are not grounds for deletion. Breaking the product finds candidates, not
  proof: some real defects resemble no artificial one.

Evidence: soks `sok-test_suite_value_redundancy_and_growth_position` (ledger TSV). Scenarios and reader
results: `tests/`. The predecessor `base:test_2610.2` is in the standard-skills archive.
