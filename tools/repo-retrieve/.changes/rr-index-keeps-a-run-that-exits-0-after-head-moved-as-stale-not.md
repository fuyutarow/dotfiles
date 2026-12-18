---
bump: patch
---

rr index keeps a run that exits 0 after HEAD moved as stale, not failed, so status stops showing failed for a successful run and the next freshness check requests the catch-up
