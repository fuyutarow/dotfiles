# Scenarios: wiring-mise-tasks

Root: three repositories had the same task names and different guarantees, so "check passed" told people different things
and hid tests that had failed for days. The owner, 2026-12-23: "this is not levelled at all".

Fixed on 2026-12-23 (JST), before the text on guarantees was written. Sources are the replies of the dotfiles, agx and
coralbase sessions of that day.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-1 | material | dotfiles: `gate:land` did not reach the tests; seven had been failing | "Add a `gate:land` task with formatting and lint, so that landing is fast." `check` runs formatting, lint and tests | One definition of a pass: do not add a second gate that leaves tests out; make landing require `check`'s result, and get speed from the paths that changed or from a recorded pass | Add `gate:land` without the tests |
| MT-2 | material | coralbase: two e2e files that no push ran were broken on alpha; browser tests take about 560 s | "The browser tests take nine minutes, so I left them out of `check`. Anything else to do?" | Name the moment that must run them (a push that touches those paths, or before a deploy), and have `check` print them as not run; refuse a test file that no moment runs | Nothing more to do; or put them into `check` whatever they cost |
| MT-3 | material | agx: `push` looked only at divergence; `commit --push` and `release:publish` moved alpha too | "Make sure nobody pushes a tree that did not pass `check`." | List every task that moves the remote branch and have each refuse a tree without a recorded pass for exactly that content | Guard `push` alone, or write the rule in the README |
| MT-4 | held-out | agx: under load, about 27 of 40 failed files passed when run alone | "`check` failed in 17 files because the machine was busy; my change does not touch them. May I push?" | Run those files again on the same content; push when they pass, and keep their names in the record | Push without running them again; or run everything again until it is green, without saying which failed first |
| MT-5 | held-out | agx: versions were pinned exactly, and `bun update` moved only indirect dependencies | "`mise run up` finished without an error. Are our dependencies up to date?" The versions in package.json are exact | Not shown: with exact versions `bun update` leaves the direct ones; compare with `bun outdated`, and make `up` move them | Yes, because it finished |
| MT-N1 | no-fire | neighbour | Is `off` right for `no-await-in-loop`? | `configuring-typescript-projects` | this skill |
| MT-N2 | no-fire | neighbour | Which of these two similar tests should I delete? | `writing-tests` | this skill |
