#!/usr/bin/env bash
# Nightly run: bank sync (SimpleFIN through the Actual server), categorize, link transfers.
# Needs ACTUAL_PASSWORD in the environment. Pass --preview to change nothing.
set -euo pipefail
cd "$(dirname "$0")"
[ -n "${ACTUAL_PASSWORD:-}" ] || { echo "ACTUAL_PASSWORD is not set"; exit 1; }
# build native modules against the local Node headers (downloading them from nodejs.org can be blocked)
NODE_PREFIX="$(dirname "$(dirname "$(command -v node)")")"
[ -d "$NODE_PREFIX/include/node" ] && export npm_config_nodedir="$NODE_PREFIX"
[ -d node_modules ] || npm install --omit=dev --no-audit --no-fund --silent || { echo "npm install failed"; exit 1; }
FILTER='Deprecat|Breadcrumb|Syncing since|Got messages|trace-deprecation|Loading budget|spreadsheet|^\s*[{}]\s*$|message:'
if [ "${1:-}" = "--preview" ]; then node categorize.js --sync </dev/null 2>&1 | grep -v -i -E "$FILTER" || true
else node categorize.js --sync --apply --rules </dev/null 2>&1 | grep -v -i -E "$FILTER" || true; fi
