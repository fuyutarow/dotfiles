---
name: designing-user-interfaces
description: >-
  Designs and reviews screens people operate: URLs, navigation, dashboards, forms, dialogs, errors;
  UI/UX, usability, 画面設計, 導線, モダナイズ. (1) Start from people, not API calls or URL shapes. Before
  proposing screens, navigation or URLs, even when asked only about URLs, show a table: actor, job, object,
  source (not needed for a fix inside one screen). Give each object one home with a URL (list, item,
  section), put each operation on that object, and cut a screen no job needs, such as a statistics home.
  (2) Beside each control say, in names people know and not internal ids, what it does, what it does not do
  and whether it can be undone. (3) A wait can be cancelled; a failure says what was and was not done, keeps
  the input, and offers a next act that can work or the text to send whoever can fix it. (4) Walk four paths
  on the running app: finish, err and fix, quit, interrupt and resume. Never call a UI finished from code or
  tests. Not visual style (frontend-design), CLI (designing-cli-contracts) or speed (web-perf).
---

# Designing user interfaces

A good interface lets the person's reason get through from start to end: they start for their own reason,
each act means what they think it means, they can stop, and knowing the time and the result they would do it
again. Fewer clicks, more options, absence of modes and longer use are not evidence of this. Usecases follow
`base-usecase-grounding` (UGP).

The failure this skill prevents: screens derived from the implementation. One screen per function, an address
as a name, a URL redesign before anyone has said who uses it. The owner then has to point out each symptom.

## 1. Structure: actors, jobs, objects, then screens

1. Read the requirements and any reference UI. Write one row per actor and job: who, what they come to do,
   the object, how often, the source. A job without a source is a question for the owner, not a screen.
   A fix inside one screen needs no table.
2. Merge actors who do the same jobs. Separate the place where staff work from the place visitors read.
3. Give each object one home: list, item, sections of the item, each with a URL that can be handed over.
   Navigation lists objects, in one place, the same on every screen.
4. Put an operation where the person finds the need for it: revoke on the row of the issued certificate, not
   on the issuing form. Record the job each screen serves; cut a screen without one.
5. Only then name and shape URLs, even when the request is only about URLs. Keep a URL that is already
   printed, shared or bookmarked.

## 2. One act

- **Who and what**: the signed-in account and the object are visible, by names the person knows. Show an
  internal id only where a job needs it, with a copy control.
- **Effect**: say beside the control what it does, what it does not do, and whether it can be undone.
- **Undo before confirmation**: if the act can be undone, do it and offer undo. If it cannot, confirm once
  and name the object and the result ("Send 500 to Yamada"), never "Are you sure?".
- **Mode**: if the same act means different things in different states, show the state where the person is
  looking. A screen that blocks the rest is justified only when the person chose it, when the act cannot be
  undone, or when it carries something more urgent than the current work.
- **Wait**: say what is awaited and where to continue, allow cancelling, and bound the time.
- **Result**: show the new value or mark it pending. Do not ask the person to reload to find out.
- **Failure**: say what was and was not done, keep the input, and offer a next act that can work. If only
  someone else can fix it, say who, and give the text to send them.

## 3. Review on the running app

For each job, walk the steps on the screen (cognitive walkthrough) along four paths: finish, err and fix,
quit, interrupt and resume. Check signifiers, navigation, feedback, recognition rather than recall,
cognitive load, consistency and platform convention at each step. Look also for dark patterns: hidden costs,
misleading questions, obstructed exits.

Group findings by common cause, worst first: the job cannot be done; the harm cannot be undone; the person
goes on without noticing. For each: job and scene, what happens, cause, repair. Prefer removing or merging to
adding. Mark what was seen apart from what is inferred, and what was not checked (narrow screens, keyboard,
screen reader). Do not fill a checklist.

Whether people were glad to have used it cannot be read from a screen. Put it to real users as a question.

## Sources

The evidence is in soks: `sok/good_user_experience_modes_user_control` (ledger UXE) and
`sok/agency_reasons_exit_voice` (ledger AGN). Read them when a claim about modes, confirmation, friction or
dark patterns decides a design. The retired `archives/skills/designing-interactions` holds the older detail
on undo architectures and response times. Scenarios: `tests/scenarios.md`; reader results: `tests/20261211-reader-results.md`.
