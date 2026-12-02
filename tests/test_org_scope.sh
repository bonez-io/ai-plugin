#!/usr/bin/env bash
# Tests for the signed-in organization's repositories: capture, the recall hook and the write gate leave a
# checkout of another organization's repository alone (assertions in org_scope.test.mjs).
#
#     ./tests/test_org_scope.sh

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "Running organization scope tests..."
node --test "$HERE/org_scope.test.mjs"
