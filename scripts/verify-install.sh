#!/usr/bin/env bash
# Installs the plugin with each real client, the way a person does, in a temporary HOME, and checks the version and the
# server address that client ends up with. No account is needed. A client that is not installed is skipped, unless
# VERIFY_REQUIRE_ALL=1.
#
#   scripts/verify-install.sh --local        this checkout
#   scripts/verify-install.sh 0.16.0         what people get now (`stable` and npm), which must be 0.16.0

set -uo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER="$(jq -r .mcpUrl "$ROOT/scripts/plugin/meta.json")"
case "${1:-}" in
  --local) LOCAL=1; VERSION="$(jq -r .version "$ROOT/package.json")" ;;
  [0-9]*) LOCAL=""; VERSION="$1" ;;
  *) echo "usage: $0 --local | <version>" >&2; exit 2 ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export HOME="$work/home" CI=1 NO_COLOR=1
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
mkdir -p "$HOME/.codex"
cd "$work"

failed=0
ok() { echo "ok: $1 has $VERSION"; }
bad() { echo "::error::$1: $2"; failed=1; }
have() {
  command -v "$1" >/dev/null 2>&1 && return 0
  if [ "${VERIFY_REQUIRE_ALL:-}" = 1 ]; then bad "$2" "the $1 command is not installed"; else echo "skipped: $2 ($1 is not installed)"; fi
  return 1
}
run() { "$@" </dev/null >"$work/log" 2>&1 || { cat "$work/log"; return 1; }; }
# expect <client> <version it reports> <server it reports>
expect() {
  if [ "$2" != "$VERSION" ]; then bad "$1" "installed version is '$2', not $VERSION"
  elif [ "$3" != "$SERVER" ]; then bad "$1" "its server is '$3', not $SERVER"
  else ok "$1"; fi
}

if have claude "Claude Code"; then
  source="https://github.com/bonez-io/ai-plugin#stable"; [ -z "$LOCAL" ] || source="$ROOT"
  if run claude plugin marketplace add "$source" && run claude plugin install bonez@bonez --config "bonez_url=${SERVER%/mcp}"; then
    version="$(claude plugin list --json </dev/null 2>/dev/null | jq -r '.[] | select(.id == "bonez@bonez") | .version')"
    server="$(claude mcp list </dev/null 2>/dev/null | sed -n 's/^plugin:bonez:bonez: \([^ ]*\) .*/\1/p')"
    expect "Claude Code" "$version" "$server"
  else bad "Claude Code" "could not install"; fi
fi

if have codex Codex; then
  source=(bonez-io/ai-plugin --ref stable); [ -z "$LOCAL" ] || source=("$ROOT")
  if run codex plugin marketplace add "${source[@]}" && run codex plugin add bonez@bonez; then
    version="$(codex plugin list --json </dev/null 2>/dev/null | jq -r '.installed[] | select(.pluginId == "bonez@bonez") | .version')"
    server="$(codex mcp list --json </dev/null 2>/dev/null | jq -r '.[] | select(.name == "bonez") | .transport.url')"
    expect Codex "$version" "$server"
  else bad Codex "could not install"; fi
fi

# Grok names a marketplace after its repository or folder, not after the name in its index.
if have grok "Grok Build terminal"; then
  source=(bonez-io/ai-plugin --git-ref stable) market=ai-plugin
  if [ -n "$LOCAL" ]; then source=("$ROOT") market="$(basename "$ROOT")"; fi
  # Claude Code's copy, which grok reads as well, would hide a broken install here.
  export HOME="$work/grok-home"; mkdir -p "$HOME"
  if run grok plugin marketplace add "${source[@]}" && run grok plugin install "bonez@$market" --trust; then
    grok inspect --json </dev/null >"$work/grok.json" 2>/dev/null
    path="$(jq -r '.plugins[] | select(.name == "bonez" and .enabled) | .path' "$work/grok.json")"
    version="$(jq -r .version "$path/.grok-plugin/plugin.json" 2>/dev/null)"
    server="$(jq -r '.mcpServers[] | select(.name == "bonez") | .target' "$work/grok.json")"
    expect "Grok Build terminal" "$version" "$server"
  else bad "Grok Build terminal" "could not install"; fi
fi

if [ -z "$LOCAL" ]; then
  # The install script copies this folder out of the same archive.
  curl -fsSL https://codeload.github.com/bonez-io/ai-plugin/tar.gz/stable | tar -xz -C "$work"
  desktop="$work/ai-plugin-stable/plugins/cursor"
  expect "Grok Build desktop (formerly Cursor)" \
    "$(jq -r .version "$desktop/.cursor-plugin/plugin.json" 2>/dev/null)" "$(jq -r .mcpServers.bonez.url "$desktop/mcp.json" 2>/dev/null)"

  version="$(npm view @bonez-io/opencode version 2>/dev/null)"
  if [ "$version" = "$VERSION" ]; then ok "OpenCode (npm)"; else bad "OpenCode (npm)" "npm's latest is '$version', not $VERSION"; fi
fi

exit "$failed"
