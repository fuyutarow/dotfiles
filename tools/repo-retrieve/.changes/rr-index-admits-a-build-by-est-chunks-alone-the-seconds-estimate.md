---
bump: minor
---

rr index admits a build by est_chunks alone: the seconds estimate, rate history and in-build max_seconds stop are removed, because a ccc build cannot be cancelled and the estimate overran (229 s planned, >600 s actual). Old rr.toml keys max_seconds/est_chunks_per_second are ignored.
