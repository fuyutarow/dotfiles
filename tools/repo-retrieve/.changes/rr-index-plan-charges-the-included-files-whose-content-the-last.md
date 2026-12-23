---
bump: minor
---

rr index --plan charges the included files whose content the last completed build did not hold, read from a manifest that build writes beside the watermark; the git diff, dirty-path list and .gitignore rules are gone, so the first plan after upgrading is one full charge. Failures are tagged errors, and a refusal ends through the exit code instead of process.exit
