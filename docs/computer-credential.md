# One sign-in per computer

Every coding tool on a computer that has the Bonez plugin (Claude Code, Codex, Cursor, OpenCode) uses the same
Bonez sign-in. The first tool you open asks once; a tool you install later finds the sign-in and asks nothing.

## What it is

A JSON file, `~/.bonez/credentials.json` (mode 600; `%USERPROFILE%\.bonez\credentials.json` on Windows), or an entry
named `bonez` in the operating system's keychain where there is one (macOS Keychain; on Linux `secret-tool`, when a
session bus is running). Setting `BONEZ_CREDENTIALS_FILE`, or `BONEZ_SESSION_SYNC_DATA` (a folder), keeps it in a file
you name instead.

```json
{
  "version": 1,
  "server": "https://gateway.bonez.io",
  "org": "<organization id>",
  "token": "...",
  "refresh_token": "...",
  "expires_at": "2026-12-08T12:00:00.000Z",
  "scopes": ["bonez:read", "bonez:memory", "bonez:sessions"],
  "session_saving": true
}
```

- `token` is a key from Bonez's setup page (no expiry, no refresh token) or an OAuth access token (refreshed with
  `refresh_token`, one process at a time).
- `scopes` are what the server issued: `bonez:read` and `bonez:memory` let the hooks recall what Bonez knows;
  `bonez:sessions` lets the plugin save sessions. Nothing else is ever in it, so it cannot write memories, run loops or
  change anything.
- `session_saving` is your answer to "save your sessions?" on the setup page. It is on only if the sessions scope was
  issued too. `/bonez:capture off` (or `bonez-session-sync.mjs disable`) turns it off for every tool at once; recall goes on.
- One organization per computer. A folder that is a checkout of a repository your organization does not have is not
  sent through it: nothing is recalled there and nothing is saved.

## Setting up and ending it

The first hook that runs on a computer with no sign-in opens the Bonez setup page once. You sign in there and choose
whether to save sessions (one click; the last 14 days are then added). Revoke the sign-in in Bonez under
Settings → Bonez Plugin, or remove it here with `node bin/bonez-session-sync.mjs logout`.

`BONEZ_TOKEN` or `BONEZ_API_KEY` in a tool's environment still override it, for machines with no browser.

## Signing in by device flow

`node bin/bonez-session-sync.mjs login` signs in with the browser's device flow and asks for the same scopes the setup
page issues: `bonez:read bonez:memory bonez:sessions offline_access`. What the sign-in service grants is what the
credential holds: if it leaves a scope out, `login` says which, and `status` shows recall as off.

Older installs kept a sign-in in `session-sync/config.json`. The plugin moves it to the computer credential only
when there is no computer sign-in. If both exist, the computer sign-in wins. The plugin removes the old secrets
from the settings file and keeps the repository list. It never retries with the old account.

If the sign-in service refuses a refresh, the plugin stops refreshing that sign-in. Run
`node bin/bonez-session-sync.mjs status` to check, then `node bin/bonez-session-sync.mjs login` to reconnect.
Without scope flags, reconnecting keeps your repository selection and leaves disabled saving off.

## What the hooks send

A hook sends your organization's Bonez server (never anywhere else) the repository's name at the start of a session,
the task text of the first prompt, and the repository-relative path of a file the agent opens, and shows the agent
what Bonez answers, marked `From Bonez`. An item already shown in a session is not shown again.

## Client counts

The plugin counts what its hooks do, to see whether they work. A count holds only:

| Field | Value |
|---|---|
| `event` | `hook` |
| `harness` | `claude`, `codex`, `cursor` or `opencode` |
| `version` | the plugin version |
| `hook` | `session-start`, `prompt` or `file-touch` |
| `items` | how many records the hook added |
| `ms` | how long it took |
| `ok` | whether it worked |

Never a prompt, a file path, a repository name or anything Bonez answered. Turn them off with `BONEZ_TELEMETRY=0`,
or `"telemetry": false` in `credentials.json`.

They go to your Bonez server (`POST /api/plugin/telemetry`, with the same sign-in), sent by a background helper with a
1.5 second deadline: a hook never waits for them and never fails because of them, and a count that does not arrive is
not retried. The server accepts only the fields above and refuses anything else.
