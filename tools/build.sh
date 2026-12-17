#!/usr/bin/env bash
# Bundles the app into a single file (app.bundle.js) so that index.html works when opened
# directly from disk (file://) as well as when hosted on GitHub Pages.
set -euo pipefail
cd "$(dirname "$0")/.."
npx --yes esbuild js/app.js --bundle --format=iife --target=es2020 --minify --legal-comments=none --outfile=app.bundle.js
ls -la app.bundle.js
