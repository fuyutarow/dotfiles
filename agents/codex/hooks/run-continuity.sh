#!/bin/sh
# shim: hook-entry
# Does nothing. Sessions started before 2026-12-24 still call it, and a missing file would stop their compaction. Delete after 2027-01-07.
exit 0
