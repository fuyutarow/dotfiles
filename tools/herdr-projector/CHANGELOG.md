# Changelog

## 0.8.1 — 2026-12-29

- The CPU of a session includes its workers, as its memory already did

## 0.8.0 — 2026-12-28

- The CPU of a session is its share of the whole machine, like the CPU of the status line, no longer percent of one core

## 0.7.11 — 2026-12-24

- Row 4 gives the reason when agx was not read.

## 0.7.10 — 2026-12-24

- Row 2 shows a context above its window as it is, and an unread context with its reason instead of ?/?.

## 0.7.9 — 2026-12-24

- Reads that only feed the display share one way to be skipped.

## 0.7.8 — 2026-12-23

- herdr-projector counts a pane's workers from agent-cpu's running_runs by the pane's session id instead of the process-attributed count

## 0.7.7 — 2026-12-11

- A one-shot claude/codex CLI run (claude update, claude plugin ..., codex exec) in a shell pane no longer gets an agent row with a no-session-id alert
- A shell pane herdr still calls an idle agent after the agent's process ended (m up running claude or agy) no longer gets an agent row
- A working Claude session's background shell count reads again: its footer's empty pill or trailing separator no longer makes the row say ? sh
- Status marks come from figures (✘ error, ⚠ warning without VS16), the same source as coralbase's CLIs
- The warning mark on the alert row keeps a visible gap before its text

## 0.7.6 — 2026-12-04

- A pane that stops being an agent has this projector's tokens cleared, so a shell no longer shows a phantom agent row.

## 0.7.5 — 2026-11-27

- Paths follow the repository's move of topic directories under config/ (for example config/cocoindex, config/zsh).

## 0.7.4 — 2026-11-26

- Row 2 marks the effort with the circle Claude Code draws for it: opus-5.5 ◐ medium, fable-5.2 ● high.

## 0.7.3 — 2026-11-26

- Row 2 shows every model in one format, the observed model and effort (opus-5.5 high, fable-5.2 medium); the agx roster lookup and its agx call are removed.

## 0.7.2 — 2026-11-26

- A ? model on row 2 is explained on the alert row (model/effort unobserved), and the error mark is a one-cell text glyph that takes the row color instead of the emoji-font heavy X.
- An agent tab whose model the agx roster does not list (Fable 5.2 while the roster still names 5.1) shows the observed model and effort, e.g. fable-5.2 high, instead of a bare ?.

## 0.7.1 — 2026-11-25

- Unavailable fleet sessions carry a kind (missing, invalid); readers branch on it instead of searching the reason text, and a paused GPU probe is recognised by its paused flag alone.

## 0.7.0 — 2026-11-25

- A Claude tab takes its name from the statusline's record or the terminal title, never from rendered footer text, so /rename reaches the Herdr tab
- Error handling uses better-result instead of neverthrow
- Row 4 of an agent's sidebar entry shows only when there is something to act on: source failures as better-result tagged errors (alert_err, red) and this session's workers and background shells running 12 minutes or more (alert_warn, yellow, with ⚠️)
- WSL is decided by isWslDistro, so a container on the WSL kernel is treated as plain Linux

## 0.6.5 — 2026-11-14

- roster ids match agx 11 claude-session/claude-api rows as one claude id

## 0.6.4 — 2026-11-12

- cpu below 10% is an idle grey band; 10-69% is green again

## 0.6.3 — 2026-11-12

- row 2 colors the ctx percentage by the shared usage thresholds, like cpu

## 0.6.2 — 2026-11-11

- Split pane metadata reports at herdr's 16-token limit so row 3 renders again

## 0.6.1 — 2026-11-11

- Row 3 fits the 48-column sidebar

## 0.6.0 — 2026-11-10

- Row 3 reports ram, workers and shells as separate tokens; counts >= 1 are cyan

## 0.5.13 — 2026-11-10

- Row 3 sh counts the agent's background shells from its footer, not plain panes in the tab

## 0.5.12 — 2026-11-10

- Row 3 fits the 40-column sidebar

## 0.5.11 — 2026-11-10

- Row 3's ram and vram show one decimal below 10G and a whole number from 10G, and anything below 0.1G reads <0.1G.

## 0.5.10 — 2026-11-10

- Show confirmed Remote Control on the first sidebar row.

## 0.5.9 — 2026-11-10

- Row 3's grey token separates memory from counts with the statusline bar (│), so a live row loses its shell count at 31 columns when the bar no longer fits; the bar drops with the last count part.

## 0.5.8 — 2026-11-10

- Row 3 fit width defaults to the measured 31-column sidebar (ROW3_FIT_WIDTH), so live rows keep their sh count.

## 0.5.7 — 2026-11-10

- Move worker and shell counts onto row 3 as wkr/sh parts of the grey resources token, space-separated with vram last and dropped first; a zero vram reading is not reported; retire the separate counts token for the three-row sidebar.

## 0.5.6 — 2026-11-09

- Show a bound Codex native title as the projected tab label and sidebar fullname; the fleet name stays the session identity and the fallback when no title is bound. Claude projection is unchanged.

## 0.5.5 — 2026-11-09

- Show the agent resource row as two sidebar rows: cpu with ram and vram, then workers and plain shell panes in the agent's tab; unknown counts read ? workers and ? shells.

## 0.5.4 — 2026-11-08

- Leave non-vendor agent tab labels unchanged.

## 0.5.3 — 2026-11-06

- Show Codex context usage from the session rollout.

## 0.5.2 — 2026-11-06

- Use middle dot separators in agent detail

## 0.5.1 — 2026-11-06

- Show session context and restore native Claude remote control detection

## 0.5.0 — 2026-11-05

- Show roster identity and observed context in agent sidebar rows

## 0.4.0 — 2026-11-03

- sidebar reports cpu as its own cpu_lo/cpu_mid/cpu_hi token by load level so herdr colors it; the rest stays one grey resources token

## 0.3.5 — 2026-11-03

- sidebar resource row prints ram and vram always in GiB with two significant figures

## 0.3.4 — 2026-11-02

- Format resource memory with two significant figures

## 0.3.3 — 2026-10-31

- Show worker count and width-bounded resource usage in the agent sidebar.

## 0.3.2 — 2026-10-31

- Resolve nested Claude pane resource ambiguity

## 0.3.1 — 2026-10-31

- Attribute pane resources by foreground process tree.

## 0.3.0 — 2026-10-30

- Project per-session RAM and VRAM resource tokens

## 0.2.0 — 2026-10-29

- Project agent CPU and worker usage from the shared snapshot.

## 0.1.20 — 2026-10-28

- Project running agx workers per matched fleet session

## 0.1.19 — 2026-10-26

- Prefer the fleet name over Codex's native thread title in pane projection

## 0.1.18 — 2026-10-24

- Narrow the projector agent fixture before mutating session and tab data

## 0.1.17 — 2026-10-24

- Hide inapplicable Codex remote control on WSL and distinguish unknown status without a link glyph

## 0.1.16 — 2026-10-24

- Show compact applicable remote-control markers and recover registered Codex rollout metadata

## 0.1.15 — 2026-10-24

- Recover live sidebar identities from current native footers and append-index titles, project observed remote-control state, and add a read-only dry run

## 0.1.14 — 2026-10-23

- Use neutral repository names in projector fixtures

## 0.1.13 — 2026-10-21

- Project native Codex titles after verified footer binding

## 0.1.12 — 2026-10-21

- Keep footer-unavailable registrations unavailable and prevent fleet refresh.

## 0.1.11 — 2026-10-20

- Coalesce fleet update bursts before projection while retaining systemd start limits

## 0.1.10 — 2026-10-20

- Recognize native selection controls with or without Earlier messages available

## 0.1.9 — 2026-10-20

- Report verified native Codex identity under herdr:codex authority and retain current footer cwd

## 0.1.8 — 2026-10-20

- Validate visible native Codex footer IDs against exact rollout metadata before projecting existing panes

## 0.1.7 — 2026-10-19

- Trigger projection on fleet session directory changes and poll Herdr panes every 60 seconds

## 0.1.6 — 2026-10-19

- Match Codex panes by their reported session id

## 0.1.5 — 2026-10-19

- Use the shared CLI conformance surface

## 0.1.4 — 2026-10-19

- Skip unchanged projection cycles and read only Codex rollout identity metadata

## 0.1.3 — 2026-10-19

- Clear stale pane identity tokens

## 0.1.2 — 2026-10-19

- Require vendor-matched Herdr session identities and shorten unknown labels

## 0.1.1 — 2026-10-19

- Add Herdr fleet session projector

## 0.1.0 — 2026-10-19

- Project fleet session identities onto Herdr tab names and pane metadata.
