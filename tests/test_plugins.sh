#!/usr/bin/env bash
# Tests the generated plugins (plugins/*): they equal what scripts/build-plugins.mjs builds from the sources, carry one
# version, hold what each build should hold, and nothing the directories refuse (tests/plugins_build.test.mjs).
#
# Offline. Runs `claude plugin validate --strict` too when the claude CLI is installed.
#
#     ./tests/test_plugins.sh

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "Running generated-plugin tests..."
node --test "$HERE/plugins_build.test.mjs"
