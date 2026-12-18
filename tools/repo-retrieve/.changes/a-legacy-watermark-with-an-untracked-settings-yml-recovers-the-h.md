---
bump: patch
---

A legacy watermark with an untracked settings.yml recovers the hashed file by removing up to 3 appended exclude lines until the digest matches, so an exclude-only change is charged incrementally
