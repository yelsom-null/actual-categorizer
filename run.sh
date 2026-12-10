#!/usr/bin/env bash
# Nightly run: bank sync (SimpleFIN through the Actual server), categorize, link transfers.
# Needs ACTUAL_PASSWORD in the environment. Pass --preview to change nothing.
set -euo pipefail
cd "$(dirname "$0")"
[ -n "${ACTUAL_PASSWORD:-}" ] || { echo "ACTUAL_PASSWORD is not set"; exit 1; }
[ -d node_modules ] || npm install --omit=dev --no-audit --no-fund --silent
FILTER='Deprecat|Breadcrumb|Syncing since|Got messages|trace-deprecation|Loading budget|spreadsheet|^\s*[{}]\s*$|message:'
if [ "${1:-}" = "--preview" ]; then node categorize.js --sync </dev/null 2>&1 | grep -v -i -E "$FILTER" || true
else node categorize.js --sync --apply --rules </dev/null 2>&1 | grep -v -i -E "$FILTER" || true; fi
