---
name: designing-cli-contracts
description: >-
  Use to design, review or fix a CLI: commands, help, output, errors, prompts, flags, or output that misled
  a caller. Design for one who knows nothing of the tool and cannot make up for it. (1) Off a terminal: no
  prompt, stdout only the JSON result; prose behind a flag. Help starts with how to find a command; offer task
  search, input schemas, close matches; list nothing that fails. (2) Each result says what was done, not done
  and unknown; exit agrees. Several items: a line each with its id or error, nonzero if any failed. A partial
  success is no ERROR: name what remains, whether retry is safe, the exact command. (3) Errors give the
  observation, mark causes as inferred, and a command that runs as written. (4) Let callers try first: dry run
  for every effect, local run, app calls without a server, before/after diff; say what is not covered.
  (5) Never guess: refuse or state a fallback, ambiguous target or a move to a revision not ahead; name the
  override. Config: XDG; flags > env > project > user > system. No GUI.
---

# Designing command-line interfaces

When the caller acts for an owner (an agent that dispatches, deploys or pays on someone's behalf), the owner also gets the per-item result from the tool's own receipts and a command to stop or redo each item. The agent's summary is not the record.

A CLI is a protocol for its human and machine consumers. Its developer experience is this: a caller who knows
nothing about the tool finds how to ask, asks once, sees what happened and knows the next act, from the
tool's own output and widely shared conventions alone. Agents are the strictest such caller. A person can make
up for a gap with memory, a web search, a glance at the screen or a colleague; an agent cannot, and guesses
with confidence instead. So design for the caller who cannot make up for it; the others lose nothing.

1. **Defaults serve that caller.** Without a TTY, never prompt; accept the input or fail. Off a terminal, stdout
   carries only the result, in a shape a program reads; progress, notices and errors go to stderr. Prose for a
   person is a flag away. The opposite default makes every agent parse tables.
2. **The tool teaches itself.** Help starts with how to find a command and gives examples. With many commands,
   offer a search by task and a schema of each command's input. An unknown command lists the closest ones.
   Help never lists what does not work; an unready command fails plainly.
3. **One result shape.** Say what was done, what was not and what is unknown, and make the exit status agree.
   A failure carries a stable code, the observation, a next act that can work and where to read more. A partial
   success is not an error: name the part that remains and whether retrying is safe. For several items print one line per
   item with its id or error, and exit nonzero if any failed. A cause you infer is marked as inferred; the next
   act is a command that runs as written, not a template. Never claim an unobserved effect succeeded; report a handoff or unknown.
4. **Close the try-and-check loop inside the tool.** Let the caller see an effect before causing it (a dry
   run), run it against local state, call the program without starting a server, and compare behaviour before
   and after a change. Each says what it did not cover. A loop the caller has to assemble from servers, ports
   and curl is where agents fail.
5. **Never guess.** Refuse or state a consequential fallback, an ambiguous target, a move to a revision
   that is not ahead of the current one, and an overwrite; stop without change and give the override. Bound waits, say what is
   awaited, time out or allow cancelling.

When suitable, use XDG config, cache and state for configuration, cache and history; prefer flags >
environment > project > user > system. Select conventions for consumers and compatibility; apply
`base-usecase-grounding` to payoff, costs, prohibitions and acceptance evidence.

> **Version**: v2612.1.0 (2026-12-12) — design for the caller who cannot make up for a gap. Grounds: Hono CLI 1.0
> and cf 1.0 documentation (soks), scenarios in `tests/scenarios.md`.

## Contract

Identify the actual human, shell, CI and agent consumers and the tasks they need. Make invocation,
effects, streams, outcomes and compatibility consistent for those callers. Do not infer semantics
from a flag, format, or exit number. State the parser profile and grammar, including relevant order, repetition, abbreviations and `--`
behavior, ambiguity and invalid input behavior; parser conventions such as `--` depend on that profile and
GNU conventions do not by themselves establish POSIX portability. Specify
stdin and help as needed. Choose a machine format only when a consumer needs one, and describe its
parsing and compatibility guarantees. For an established CLI preserve its existing promises unless
a migration is justified.

For state-changing commands, describe effects, partial results and what remains after interruption;
state what can be inspected or cleaned up and when retry is safe. A preview must say which effects it suppresses and when its forecast is
accurate; a force option must identify protections it bypasses and how that bypass is acknowledged. Support recovery appropriate to the
cost: where feasible offer undo, and where an irreversible action carries material cost provide an
appropriate safeguard. Decide whether confirmation, undo or both are needed from the actual risk.
Do not claim atomicity or idempotence without their preconditions. For multiple items describe
continuation, aggregation and per-item reporting when some fail.

Distinguish results when callers need different recovery. Do not report an unobserved effect as
success: report a handoff or unknown result. Make a consequential fallback visible or refuse it;
identify its target and recovery where applicable. Bound external waits and indicate material delays;
choose warning thresholds above ordinary variation. The incidents motivating these choices are in
`tests/local-failure-corpus.md`. For silence, false success or a wrong target, fix the command's
outcome and behavior before polishing an error message.

For each relevant failure, give a human understandable observation and, when justified, a next
step; distinguish observed facts from inferred causes. Select exact, conditional, investigative or
no recovery according to evidence. Do not offer an unverified repair as certain. Expose useful
location and related evidence, and make errors distinguishable without color alone. Where a stable
machine diagnostic is needed, define its identifier and compatibility. Test representative success,
failure, noninteractive and interruption paths on the actual command; a structural check alone
cannot prove behavior. For a substantial diagnostic, use one `assets/diagnostic-card.md` per failure class; choose the
recovery mode from evidence and validate exact recovery and its preconditions. Check by eye that the card has every required field and that its recovery mode matches its evidence.
This check does not establish truth:
execute positive and negative cases and record their command and expected output, exit and channel.

Declare stable, extensible, deprecated or unpromised surfaces as appropriate and verify changes
against affected consumers. For machine output specify version and unknown-field handling when they matter.
Record exact command and input, output, exit and expected result for representative accepted and
rejected paths, and compare them with the contract being accepted. Record evidence and its limits; do not treat a dependency's exit alone as proof
of an external effect. For config integrity, effective authority and trust, use
`governing-configuration-systems`; CLI storage and override defaults are below.

## Conditional defaults

Use the following CLIG conventions when they suit the command and its consumers; justify deviations
when compatibility, safety or the use case calls for them. CLI Guidelines by contributors, licensed
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); these are adapted from
[Command Line Interface Guidelines](https://clig.dev/).

- [Basics](https://clig.dev/#the-basics): success exits zero, failure nonzero; put primary results on
  stdout and diagnostics on stderr. Choose specific exit meanings for actual recovery needs.
- [Help](https://clig.dev/#help): offer `-h` and `--help`, lead with examples, and give short help
  on missing required input. [Documentation](https://clig.dev/#documentation): consider detailed
  terminal documentation and a web reference, including a man page when useful.
- [Arguments and flags](https://clig.dev/#arguments-and-flags): favor explicit flags for options,
  provide long names and short aliases for frequent options, use familiar names, and support `-`
  for file streams where appropriate. Avoid secrets in flags because process arguments may be visible.
  [Subcommands](https://clig.dev/#subcommands): use consistent naming, flags and output across them;
  avoid ambiguous names and arbitrary prefix abbreviations.
- [Output](https://clig.dev/#output): make human results legible, provide machine output when needed,
  disable color on non-TTY or `NO_COLOR`, offer quiet output when useful, and indicate useful next
  steps after changes. Preserve machine-readable output from decoration and progress.
- [Errors](https://clig.dev/#errors): distinguish an actionable diagnostic from the result channel.
- [Interactivity](https://clig.dev/#interactivity): prompt only with interactive stdin; give automation
  a noninteractive input path, such as `--no-input`, and actionable failure if input is missing.
  Hide password echo and provide a way to exit prompts.
- [Signals](https://clig.dev/#signals): respond promptly to Ctrl-C, bound cleanup, and consider a
  second interrupt to skip cleanup when safe. Specify remaining state and retry consequences.
- [Configuration](https://clig.dev/#configuration) and [environment variables](https://clig.dev/#environment-variables):
  use flags for invocation-specific options and environment or files for persistent settings; prefer
  flag > environment > project > user > system when those layers exist. Document overrides, validate
  inputs; get consent and show changes before modifying another person’s configuration. Use
  dedicated files rather than appending to unrelated config. Name environment variables with uppercase
  letters, digits and underscores, avoid generic names, and honor established variables such as
  `NO_COLOR`, `EDITOR`, proxy settings and `PAGER` where applicable. Treat `.env` as a limited
  string-based convenience, not a substitute for structured configuration. Prefer a credential file,
  pipe, socket or secret manager to environment variables for secrets.

For storage, separate configuration, durable data, disposable cache and persistent local state.
On Unix-like systems XDG is a default: `$XDG_CONFIG_HOME` (otherwise `~/.config`),
`$XDG_DATA_HOME` (`~/.local/share`), `$XDG_CACHE_HOME` (`~/.cache`), and `$XDG_STATE_HOME`
(`~/.local/state`); XDG paths must be absolute. On Windows choose roaming or local AppData according
to data and roaming needs. On macOS choose XDG or native Library locations for the CLI's consumers;
neither is universally superior. Honor explicit overrides and existing legacy locations with a
compatible, documented migration. See [XDG Base Directory](https://specifications.freedesktop.org/basedir/latest/)
and [Windows known folders](https://learn.microsoft.com/en-us/windows/win32/shell/knownfolderid).

## Scope

This skill owns CLI interaction, diagnostics and protocol decisions together. For an existing
interface, inspect its actual behavior and consumers; for implementation follow the repository and
language owner. General design principles belong to `base-usecase-grounding`.
