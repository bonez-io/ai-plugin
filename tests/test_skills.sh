#!/usr/bin/env bash
# Tests the six skills and four commands: names, trigger-first descriptions, the public tools they use, no removed
# tool, wording that is safe in a directory build, and the loops the building-loops skill shows.
# The assertions live in tests/skills.test.mjs (Node's built-in runner); this wrapper gives CI and local
# runs the repo's one-entrypoint-per-test-file shape.
#
# Offline.
#
#     ./tests/test_skills.sh

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "Running skill and command tests..."
node --test "$HERE/skills.test.mjs"
