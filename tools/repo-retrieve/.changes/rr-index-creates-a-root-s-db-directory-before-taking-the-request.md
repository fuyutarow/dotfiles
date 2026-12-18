---
bump: patch
---

rr index creates a root's DB directory before taking the request lock, so the first index of a never-indexed root no longer fails with ENOENT
