#!/usr/bin/env bash
# Tests the hooks of the full builds (plugins/claude, plugins/codex, plugins/cursor) the way each harness runs them.
# The assertions live in tests/legs.test.mjs (Node's built-in runner).
#
# Offline.
#
#     ./tests/test_legs.sh

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "Running per-harness hook tests..."
node --test "$HERE/legs.test.mjs"
