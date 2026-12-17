#!/usr/bin/env bash
# Builds the demo site into site/dist (static, Cloudflare Pages).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf site/dist && mkdir -p site/dist
npx esbuild site/src/live.js --bundle --format=esm --platform=browser --minify --outfile=site/dist/live.bundle.js --log-level=warning
cp site/index.html site/styles.css site/tokens.css site/base.css site/app.js site/_headers site/dist/
# The page falls back to this saved report when the CI-published one is not reachable.
if [ -f reports/routing-report.json ]; then cp reports/routing-report.json site/dist/report.json; else cp site/report.json site/dist/report.json; fi
echo "built site/dist"
