#!/bin/bash
# The Stop-hook: the sweep must pass before any session that touched data can end.
cd /mnt/d/code/playground/ark/dsl/deal-studio-ohos
if [ ! -f tools/local-jev/eval/data-consistency-sweep.py ]; then
  exit 0  # the script isn't there (a fresh clone) — nothing to enforce
fi
OUT=$(python3 tools/local-jev/eval/data-consistency-sweep.py 2>&1)
TOTAL=$(echo "$OUT" | grep '^TOTAL' | grep -o '[0-9]*')
if [ "$TOTAL" != "0" ]; then
  echo "DATA-INTEGRITY SWEEP FAILED ($TOTAL issues):" >&2
  echo "$OUT" | tail -12 >&2
  exit 1
fi
exit 0
