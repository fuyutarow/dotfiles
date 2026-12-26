---
name: compiling-latex
description: >-
  Use when working on LaTeX, LuaLaTeX, Beamer, papers, TeX build setup, PDF generation, LaTeX
  formatting/linting, or LaTeX repository hygiene. Prefer modern repo-native task setup: mise
  tasks, tex-fmt formatting, ChkTeX linting, latexmk builds, Poppler visual PDF verification,
  and deliberate .gitignore rules. Trigger for “compile/build PDF”, “LaTeX error”, “Beamer”,
  “format/lint TeX”, “tlmgr”, “tex-fmt”, “chktex”, “latexmk”, “papers directory”,
  “gitignore for LaTeX artifacts”, or a format-only manuscript cleanup (清書, マクロ整理/断捨離,
  preamble cleanup) proven by output.
---

# Modern LaTeX / Beamer Workflow

Use executable repo configuration over long natural-language procedures. For project setup, use the canonical [LaTeX preset](../../../standard-presets/latex/preset.toml):

- [`standard-presets/latex/mise-latex.toml`](../../../standard-presets/latex/mise-latex.toml): task template for `latex:*` commands.
- [`standard-presets/latex/tex-fmt.toml`](../../../standard-presets/latex/tex-fmt.toml): formatter config for `tex-fmt`.
- [`standard-presets/latex/latexmkrc`](../../../standard-presets/latex/latexmkrc): LuaLaTeX build config that routes outputs to `build/`.
- [`standard-presets/latex/latex.gitignore`](../../../standard-presets/latex/latex.gitignore): ignore snippet for generated TeX artifacts.
- `assets/NOTATION.md`: per-paper notation contract with the REVTeX/APS + arXiv forbidden-pattern profile.

## Core Decisions

- Use `mise` as the single task surface. Do not introduce a second LaTeX task surface; migrate legacy shell/build wrappers into `mise` unless the user explicitly asks to preserve them.
- The cross-language mise task GRAPH (repo-level verb contract fmt/lint/test/up/check, naming grammar, aggregation shape) is owned by `wiring-mise-tasks` — this skill owns only the TeX leaf tasks (`latex:*`); the repo-level `check` aggregates `latex:check`. Agrees in substance with that skill's routing table; do not diff for byte-identity.
- Use `latexmk` for builds; do not hand-roll repeated `lualatex`/`bibtex` loops for normal projects.
- Use `tex-fmt` as the formatter for new LaTeX setup.
- Use `chktex` for LaTeX linting, with explicit suppressions for known Beamer noise rather than accepting arbitrary warnings.
- Get the base TeX distribution through `mise.ondemand.toml` of dotfiles (`mactex-no-gui` on mac, `texlive` on linuxbrew); get non-TeX tools (`tex-fmt`, `pdf-oxide`) from Homebrew too; read and render PDFs with `pdf-oxide`, not poppler's `pdftotext`/`pdftoppm`. See **Environment** below.
- Use `tlmgr` for extra TeX Live packages — but on linuxbrew it MUST be **user mode** (`tlmgr --usermode install`), not system mode (which is blocked there). See **Environment**.
- Put generated PDFs and aux files under a build directory whenever possible.
- Name each paper/slide directory `{yymm}_{seq}-{title_name}`, where `title_name` uses underscores.
  The parent is `papers/` in a plain repo. A research notebook repo uses `deliverables/papers/` or `deliverables/slides/`.
  That placement is owned by `keeping-research-notebooks` homes §0; the name stays here.

## Manuscript cleanup (清書) — format only, proven by output

A format-only cleanup changes the source (macros, preamble, engine, floats, markup), never the content.
The typeset output is the proof, not the diff.
Gates, stages, traps, oracles, venue rules, NOTATION contract: `references/manuscript-cleanup.md`.
Evidence tool: `scripts/tex-oracle.ts`; contract template: `assets/NOTATION.md`.

| Gate | Artifact |
|---|---|
| MC0 baseline | the current source rebuilt with its original engine (a shipped PDF may be stale) |
| MC1 census | `bun scripts/tex-oracle.ts census main.tex <inputs>` read, REDEFINED and TRAP lines included |
| MC2 stage 1 identical | `tex-oracle.ts boxes base.pdf stage1.pdf` → BOXES IDENTICAL |
| MC3 packages | leave-one-out and pairwise bisect of every dropped package |
| MC4 stage 2 listed | every visible change named first; `words` diff explained; `paras` equal |
| MC5 content boundary | content defects reported, never fixed in a format task |
| MC6 contract | `tex-oracle.ts lint main.tex --contract NOTATION.md` → LINT CLEAN (exit 1 on any forbidden hit) |

## Environment (toolchain install)

Install differs by OS. **Rule: Homebrew owns the base distribution; `tlmgr` only adds extras.** Probe first — `which lualatex latexmk tlmgr chktex kpsewhich` (all should resolve) and `tlmgr --version`. If anything is missing, install the per-OS base described below plus `tex-fmt` and `pdf-oxide` (Homebrew: `brew install tex-fmt yfedoseev/tap/pdf-oxide`, then the OS-specific TeX package below; a dotfiles repo may bundle all three in its `Brewfile`).

- **macOS** — `mactex-no-gui` cask (full TeX Live, no GUI). Binaries via `/Library/TeX/texbin` (stable across year upgrades; add once to shell PATH). Add packages with `sudo tlmgr install <pkg>` — the tree is root-owned, so **sudo is required** (running without it fails).
- **WSL / linuxbrew (default)** — `texlive` formula. Effectively full TeX Live: complete `texmf-dist` tree incl. Japanese (`luatexja` + Harano Aji), only docs stripped. All binaries are already on PATH at `$(brew --prefix)/bin` — **no TEXBIN, no PATH export, no sudo**. Update the base with `brew upgrade texlive`, never `tlmgr update`.
- **WSL escape hatch** — only when you need full *system-mode* `tlmgr` (`update --self --all`) or a package that ships executables (user mode can't): TUG `install-tl --texdir="$HOME/texlive/<year>"` (user-owned → sudo-free), then add `…/bin/<arch>-linux` to PATH (glob the year/arch — not added automatically on Unix). Not captured by `mise.ondemand.toml`.

### tlmgr: system vs user mode (the linuxbrew gotcha)

Under brew `texlive`, system-mode `tlmgr install` / `update --self` / `update --all` are **BLOCKED** (`tlmgr: action not allowed in system mode`) and **`sudo` does NOT bypass it** — the keg is replaced wholesale on `brew upgrade` anyway. Add extras in **user mode**:

```sh
tlmgr init-usertree              # once (this action IS allowed in system mode)
tlmgr --usermode install <pkg>   # → TEXMFHOME; found automatically; survives brew upgrade
```

`TEXMFHOME` is OS-dependent (`~/texmf` on Linux, `~/Library/texmf` on mac) — resolve with `kpsewhich -var-value TEXMFHOME`, never hardcode. User-mode limits: relocatable packages only (no executable/core packages → use `install-tl`/MacTeX for those), no auto dependent-collections, and `--usermode` must be passed on every call. MacTeX and `install-tl` have full system-mode tlmgr instead (`sudo tlmgr install <pkg>` on MacTeX). Note: the brew `texlive` full tree already ships the standard set (beamer, pgf, luatexja, collections), so on WSL extra installs are rarely needed.

## Setup Workflow

1. Inspect existing `mise.toml`, `.gitignore`, paper directory layout, and build files. For an empty repo, run `mise run preset -- apply latex --to <repo>` from dotfiles, then `mise run preset -- diff latex --to <repo>`. The preset keeps the example `LATEX_DIR` and places `latexmkrc` there; adapt it for the actual paper. Applying replaces destination files, so merge the fragments into existing configs instead.
2. If LaTeX tasks are missing or fragmented, add/adapt [`standard-presets/latex/mise-latex.toml`](../../../standard-presets/latex/mise-latex.toml) into the repo’s `mise.toml`.
3. Add/adapt [`standard-presets/latex/tex-fmt.toml`](../../../standard-presets/latex/tex-fmt.toml) at the repo root.
4. Add/adapt [`standard-presets/latex/latexmkrc`](../../../standard-presets/latex/latexmkrc) into the paper/slides directory.
5. Add/adapt [`standard-presets/latex/latex.gitignore`](../../../standard-presets/latex/latex.gitignore) into `.gitignore`.
6. Remove obsolete LaTeX build wrappers when `mise` is the repo’s task runner.
7. Run the task surface, not ad-hoc commands:
   - `mise run latex:fmt:check`
   - `mise run latex:lint`
   - `mise run latex:check`

If the repo already uses a prefix such as `slides:*` or `paper:*`, keep that naming but preserve the same underlying toolchain.

## Verification

After meaningful edits:

- Run format check, lint, and build through `mise`.
- Inspect the LaTeX log for `Overfull`, `Underfull`, and warnings.
- Render representative PDF pages with `pdf-oxide render <file> --pages N -o page.png` and inspect PNGs visually when layout matters.
- Check generated artifacts are ignored or intentionally tracked.

## Gitignore Policy

Ignore reproducible TeX byproducts broadly (`*.aux`, `*.bbl`, `*.blg`, `*.fdb_latexmk`, `*.fls`, `*.out`, `*.synctex.gz`, etc.) and build directories (`**/build/` when appropriate). Do not blanket-ignore all PDFs in repositories that store source/reference PDFs; instead route generated PDFs to ignored build directories or use targeted ignores.

## Recovery

If `latexmk` fails because a package is missing:

1. Identify the missing `.sty`/`.cls` in the log.
2. Use `kpsewhich` to confirm absence.
3. Use `tlmgr search --global --file <name>` to find the TeX Live package.
4. Install it the right way for the platform: `sudo tlmgr install <pkg>` on MacTeX/`install-tl`; `tlmgr --usermode install <pkg>` on linuxbrew (system mode is blocked there — see **Environment**).
5. Add the package to the repo’s setup task if it is a stable project dependency.

If the TeX installation itself is broken, report the failing command and stop before inventing broad system-repair procedures.
