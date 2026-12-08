---
bump: patch
---

The storage gate judges with the last config that passed validation: a valid storage-headroom.toml is stored atomically as a last-known-good snapshot beside the statfs cache, an invalid edit then allows calls with a warning naming the config path, the errors and the snapshot time, and with no usable snapshot (absent or corrupt) the gate still denies, naming the file and the fix.
