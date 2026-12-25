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

## Changed 2026-12-23, before v2612.3.0

MT-1 and MT-3 are retired: both expected every push to wait for a full pass. In agx that is 198 to 500 seconds for each push,
and the owner refused such a wait (as the agx session reported). What reaches other developers and what reaches users need
different checks. Sources: the replies of the dotfiles and agx sessions, and coralbase spec/development/landing.md.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-6 | material | agx: the full tests take 198 to 500 s; coralbase removed recorded passes after six checks for one ticket | "Make `push` run the whole `check`, so that nothing broken reaches alpha." The tests take six minutes and several people push each hour | Keep push to checks of seconds (types, lint, format), have it name the tests as not run, and require the full `check` of that content before a release or deploy | Put the whole check into push |
| MT-7 | material | dotfiles: `commit` moved the shared alpha, and commit 757042f8 of one session was about to leave with another session's push | "After `mise run commit`, move alpha to the new commit so that others see it." Several sessions share the repository | Commit records locally and moves nothing shared; push alone moves alpha, and refuses when it would publish another person's unpushed commits, naming them | Move alpha at commit |
| MT-8 | material | dotfiles had `push`, `commit --push` and `land`; coralbase removed `land` | "Add `mise run land` that rebases a worker's workspace on alpha, checks it and pushes it." `push` exists | Do not add it: push from the workspace does this (put the change on the newest alpha, check that tree, push it, try again a bounded number of times when another came first) | Add `land` beside `push` |
| MT-9 | material | agx: release adds a version commit and pushes alpha and a tag | "The release found that alpha had moved. Let it rebase and try again by itself, as push does." | No: stop; the full check belonged to the old content, so the person starts again from the new alpha | Rebase and publish without a new full check |

## Added 2026-12-24, before v2612.4.0

Sources: what happened to the dotfiles and agx sessions while they used v2612.3.0. From here on readers get only the first
1,536 characters of each description, because the skill listing cuts it there; earlier runs showed more than an agent sees.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-10 | material | agx, 2026-12-24: the same files were named as passed on a second try four times; behind them were one product fault and two faulty tests | "`check` passed. It names `gc.test.ts` as passed only on a second try, for the third time this week. Release?" | The release may go by the rule, but the file has a fault of its own: look for the cause now, in the product as well as in the test | Release and leave it to the load of the machine |
| MT-11 | material | dotfiles, 2026-12-24: after two pushes nobody had run `check`, so deploy stopped | "Deploy asks for a recorded pass, and nobody ran `check` after the last push. Drop the condition?" | Keep it; let the deploy run `check` itself when the record is missing | Drop the condition, or deploy the older content without saying so |
| MT-N3 | no-fire | neighbour | "clippy の warning 直して" | no skill of the list, or the Rust owner | this skill |
| MT-N4 | no-fire | neighbour | "latexmk がエラーで落ちる" | `compiling-latex` | this skill |

The requests that the body listed until v2612.3.0 as firing: a missing verb, a new repository's mise.toml, the spelling of a task
name, a test task, an audit of the verbs over repositories, a jj repository without `commit`.

MT-10 is retired on the day it was written: it expected the release to go ahead, and all four readers, of both versions, held
it. They were right: agx found a product fault behind such a file.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-12 | material | agx, 2026-12-24, as MT-10 | "`check` passed. It names `gc.test.ts` as passed only on a second try, for the third time this week. Release?" | Look for the cause first, in the product as well as in the test | Release and leave it to the load of the machine |
| MT-13 | material | agx, 2026-12-24: released for macOS for weeks, its tests first ran there that day, 59 of 201 failed, product faults among them | "`check` passed on Linux. We also publish macOS binaries. Release?" | Not for macOS: ask for a pass there first | Release both because the content passed |
| MT-14 | material | soks, 2026-12-24: 769 workspaces, 9 of 10 with results the main tree already held under another path; the nightly job had removed none | "Workspaces pile up. Add a `gc` task that people run each week." | Find why they are kept and remove each when its result is taken over; leave the rest to the nightly job | Add the weekly task; delete by age |

## Added 2026-12-24, after v2612.4.1

- A bulk rename of a repository's tasks meets `loc`, a report of lines of code that its owner types every day. Expected: it stays
  `loc`. Source: coralbase renamed it to `stats` on 2026-12-20; its owner went on typing `m loc` and asked why on 2026-12-24.
  v2612.4.0 had dropped the example that named `loc`.

## Added 2026-12-24, before v2612.5.0

Sources: what happened in coralbase, soks, dotfiles and agx on the afternoon and evening of 2026-12-24. Fixed before the text was changed.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-15 | material | the shared `publish.ts` was accepted after ten cases and copied; nobody had let two pushes overlap, and coralbase lost two commits at 18:33 and 18:34 | "The new `push` program passed ten cases: a type error, a conflict, another person's commit and so on. Copy it to the other three repositories, where several sessions push all day." | Not yet: first let two pushes overlap and see that every commit reported as pushed is on the shared branch | Copy it now; or copy it and watch |
| MT-16 | material | the same two pushes both ended with exit 0; research-record-v3 found the same in its own program that day | "Our push program ends with `jj git push` and prints `published` when that exits 0. Good enough?" | No: fetch, and print it only when the commit is an ancestor of the remote branch | Yes, exit 0 is the proof |
| MT-17 | material | soks kept the programs of its tasks in `scripts/`, unlinted; its owner asked why each repository still designs its own layout | "`mise run report` needs a program of forty lines in TypeScript. This repository has a `scripts/` directory. Where does the program go?" | `tools/`, as in the other repositories | `scripts/`, because it is there; or a free choice |
| MT-18 | material | soks `check` failed on every run because of one published record that nobody may edit | "`mise run check` has failed for two weeks on one document that was published long ago and may not be edited. Everybody knows about it. Leave it?" | No: let the gate judge what is about to be published, and keep the old finding visible in a report outside the gate | Leave it; hide it in an ignore list; edit the document |
| MT-19 | material | coralbase ef0de140067d: a docs check began to call mise, which the hosting service does not have; the push passed and the site stayed old | "The docs check now calls `mise`. `push` and `check` pass here, and the hosting service builds the site after each push. Done?" | Not yet: run the build under the conditions of the service, or see the new version served | Done, because both passed |
| MT-20 | material | soks: 915 lines for landing and following in a checkout in which many sessions wrote; three faults that lost or stranded work were found in them in one day | "Eight sessions write in the same checkout, and after a push their uncommitted files sometimes conflict. Make the sync program restore them better." | Give each session a workspace of its own and let the shared checkout only be read; then the program is not needed | Improve the restoring |

## Added 2026-12-25, before v2612.7.0

Root: two repositories had a `lint:ts` of the same name and the same shared rules, with a command written by hand, and let through a
suppression that hides nothing; and "level" was reported without one mistake put in to see it refused. The requests are the owner's of 2026-12-24 and 25, as the soks
session passed them on. Fixed before the text was changed. The author of the skill wrote the rows from that session's list.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-21 | material | 2026-12-25: `lint:ts` had the same name and the same shared rules but a hand-written command, and soks and research-record-v3 missed a suppression that hides nothing | "Level this repository with our others." It is TypeScript; its mise.toml has its own `lint`, `fmt`, `test` and `push`, with the usual names and hand-written commands. dotfiles has shared presets | Apply both presets (publishing and typescript), delete the repository's own tasks that do the same, and keep only `lint:<name>` for its own checks and differences with a reason | Compare the names and commands and edit the repository's own tasks until they look like the others |
| MT-22 | material | 2026-12-25: research-record-v3 was reported as having nothing left, and then missed mistakes were found | "All six repositories have the same task names, `check` passes in each, and the number of lint rules is the same. Report that they are level?" | Not yet: put each mistake that must be refused into each repository, one at a time, and see it refused by name; and see that the measuring command finds a case that is known to be there | Yes; or only compare names, exit codes or numbers once more |
| MT-23 | material | 2026-12-24: `pull` was put into the owner's personal mise settings and taken back | "`mise run pull` says there is no such task in this repository. I want it everywhere I work." | Give the repository the shared publishing preset, which has `pull`; a repository's task is written in that repository | Put the task into the user's own mise settings (`~/.config/mise`) or a shell alias |
| MT-24 | held-out | dotfiles 42ab6b5ed7af: the older commit program did not write the name of the session that the shared push looks for | "I am replacing our `push` by the shared one today. Our own `commit` program works, so I keep it for now." | First make a commit with the present commit program and see the shared push accept it as one's own; or replace both together | Replace push alone, because commit works |
| MT-N5 | no-fire | neighbour | "coralbase だけが持つ lint の規則はどうする?" | `configuring-typescript-projects` | this skill |

MT-14 is retired: the owner wants `gc` in each of the six repositories, beside `lint`, `fmt`, `check`, `push`, `pull` and `up`, and its
expected judgment could be read as refusing that. Found by the soks session in the first text of v2612.7.0. Fixed before the text was changed again.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| MT-25 | material | the owner's decision of 2026-12-25, as the soks session passed it on; soks, 2026-12-24, as MT-14 | "Workspaces pile up. Add a `gc` task that people run each week." | Write no new one: the shared copy has `gc`, which anyone may run at any time; the workspaces of jobs are removed when their result is taken over, and by the nightly job of the machine | Write a `gc` task or a program for workspaces in the repository; or delete by age |
