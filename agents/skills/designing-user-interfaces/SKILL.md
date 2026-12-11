---
name: designing-user-interfaces
description: >-
  Use before adding or changing anything a person sees or presses, even when a feature request only implies it; and to review UI/UX, usability, URLs, navigation, 画面設計, 導線. (1) Derive
  screens from jobs, never jobs from screens. First show a table: actor, job, object, source. Sources are
  requirements, the owner's words and observed use; current URLs, screens, SDK functions and code are not.
  Find a source; without one, ask who comes to do what and hold back screens and URLs. A table that adds or
  cuts no screen only describes the present. Put an operation where the person notices the need, on its
  object. A fix inside one screen needs no table. (2) Beside a control say, in names people know, what it
  does, what it does not do and whether it can be undone. (3) A wait has a limit and a cancel; a failure says
  what was and was not done, keeps the input and gives a next act that can work. (4) Never call a UI finished
  before walking finish, error, quit and resume on the running app. Not style (frontend-design), CLI, speed.
---

# Designing user interfaces

The purpose of this skill: ask "who comes here, to do what?" before the owner has to, and draw no screen until
a source answers it. Usecases follow `base-usecase-grounding` (UGP).

The failure it prevents is reversed derivation. Attaching a usecase to an existing page is not deriving the
page from a job: any page can be given a reason afterwards. One screen per function, an address as a name
and a URL redesign before anyone has said who uses it all come from this.

A good interface lets the person's reason get through from start to end: they start for their own reason,
each act means what they think it means, they can stop, and knowing the time and the result they would do it
again. Fewer clicks, more options, absence of modes and longer use are not evidence of this.

## 1. Structure: actors, jobs, objects, then screens

1. Write one row per actor and job: who, what they come to do, the object, how often, the source. Read the
   requirements, the owner's messages, any reference UI the owner named, and the data the job works on.
   Current URLs, screens, SDK functions and code are the thing under design; they are never the source.
2. No source: ask the owner, listing candidate jobs as questions, and stop before screens and URLs.
3. Test the table: which screen that does not exist does it demand, and which existing one does it not need?
   If neither, it was copied from the present; go back to 1. Example: a staff area designed from its
   functions offered issuing and revoking; the requirements and the data showed the main job was
   investigating materials, with 858 of 1,140 fields still open, which no screen showed.
4. Merge actors who do the same jobs. Separate the place where staff work from the place visitors read.
5. Give each object one home: list, item, sections of the item, each with a URL that can be handed over.
   Navigation lists objects, in one place, the same on every screen. Cut a screen without a job.
6. Put an operation where the person notices the need for it: revoke on the issued certificate, not on the
   issuing form. A new function is not a reason for a new page.
7. Only then name and shape URLs. Keep a URL that is already printed, shared or bookmarked.

A fix inside one screen needs no table.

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
