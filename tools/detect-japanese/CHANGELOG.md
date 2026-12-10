# Changelog

## 0.2.3 — 2026-12-11

- A Japanese term list (nouns joined by 、・：, brackets or spaces) no longer reads as a Chinese sentence and blocks the reply
- Fewer false rejections: long Han-only segments block a reply only when their Han is at least twice the reply's kana

## 0.2.2 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.2.1 — 2026-10-15

- Use asynchronous process execution in CLI tests.

## 0.2.0 — 2026-10-12

- Classify English evidence from runs of at least three plain words and use a 1.5 weight for each Japanese kana/Han character. This admits concise Japanese status prose with identifiers while letting a whole English sentence outweigh a short Japanese preface; a simplified-Han marker guard continues to block Chinese prose.

## 0.1.0 — 2026-10-12

- Add deterministic, local Japanese-primary prose classification for reply-language hooks.
