#!/usr/bin/env bash
# Reuse the complete compiler, backend, frontend and older browser checks.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/verify_m2.sh"
npx playwright test --config playwright.m3.config.ts
npx playwright test --config playwright.atlas-live.config.ts
printf 'PASS: versioned atlas, including Clang to browser. Evidence retained: %s\n' "$proof"
