#!/usr/bin/env bash
# Tests for the computer credential (bin/lib/credential.mjs), the hooks that recall with it, and the client counts.
# The assertions live in tests/credential.test.mjs (Node's built-in runner, local stub servers, no network).
#
#     ./tests/test_credential.sh

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "Running computer credential tests..."
node --test "$HERE/credential.test.mjs"
