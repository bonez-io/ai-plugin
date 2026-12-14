#!/usr/bin/env bash
# Runs any command, and every process it starts, away from the developer's real files and credential stores:
#   - HOME and USERPROFILE are a fresh temporary folder;
#   - BONEZ_CREDENTIAL_STORE=file, so the OS keychain is never chosen;
#   - fake `security` and `secret-tool` helpers come first on PATH: they only log their arguments and fail.
# It fails (exit 97) when anything called one of them, so a test that reaches for the OS store cannot pass silently.
#
#     ./tests/with-isolated-env.sh ./tests/test_session_sync.sh
#     ./tests/with-isolated-env.sh node --test tests/opencode_replay.test.mjs
set -euo pipefail

HOME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/bonez-isolated-home-XXXXXX")"
BIN="$HOME_DIR/fake-os-helpers"
CALLS="$HOME_DIR/credential-helper-calls.log"
mkdir -p "$BIN"
for name in security secret-tool; do
  printf '#!/bin/sh\necho "%s $*" >> "%s"\nexit 1\n' "$name" "$CALLS" > "$BIN/$name"
  chmod +x "$BIN/$name"
done
trap 'rm -rf "$HOME_DIR"' EXIT

export HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" BONEZ_CREDENTIAL_STORE=file
export PATH="$BIN:$PATH"
unset DBUS_SESSION_BUS_ADDRESS CLAUDE_PLUGIN_DATA BONEZ_CREDENTIALS_FILE

status=0
"$@" || status=$?
if [ -s "$CALLS" ]; then
  echo "an OS credential helper was called:" >&2
  cat "$CALLS" >&2
  exit 97
fi
exit "$status"
