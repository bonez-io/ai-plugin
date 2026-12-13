# Delegated work in OpenCode: what is saved, how to replay it, how health is reported

OpenCode lets a session hand work to child sessions (and they to theirs). When capture is on, the plugin saves the
main session as before and adds one thing: *which delegated sessions took part, and which of them created a GitHub pull
request*. It never saves what a child said or did.

## What is sent

Only for the main (root) session, only when saving is on, and only inside the capture scope and the organization's
connected repositories. Two optional fields join the conversation record next to its messages:

```jsonc
{
  "createdPrs": [{ "pr": "owner/repo#12", "via": ["ses_…child", "ses_…grandchild"] }],
  "delegatedSessions": [
    { "id": "ses_…child", "parentId": "ses_…root", "createdAt": "2027-01-15T08:00:00.000Z",
      "updatedAt": "2027-01-15T08:01:30.000Z", "outcome": "completed" }
  ],
  "delegationTruncated": false
}
```

| Field | Meaning |
|---|---|
| `createdPrs[].pr` | repository-qualified pull request, from a completed `gh pr create --repo owner/repo` whose output holds exactly one matching pull request URL |
| `createdPrs[].via` | session IDs from the main session's first child down to the session that ran the command; `[]` when the main session ran it |
| `delegatedSessions[]` | one record per delegated session the OpenCode harness itself confirms: it exists, names its parent, is not a fork, and shares the main session's folder and project. Includes children that created nothing |
| `delegatedSessions[].parentId` | the immediate parent (the main session or another child), so the tree can be rebuilt |
| `createdAt`, `updatedAt` | ISO 8601 UTC, left out when OpenCode did not report them |
| `outcome` | `completed`, `failed` or `unknown`: what OpenCode recorded for the child, else what its parent's call reported |
| `delegationTruncated` | `true` when the walk stopped at its limits: 128 delegated sessions, 8 levels, 128 pull requests |

Fields are absent for a session with no delegation, so old and new clients, and old and new servers, keep working.
`delegationTruncated` is present (true or false) whenever `delegatedSessions` is.

What is never sent: a child's messages, titles, prompts, commands, tool output, folders or file paths; a fork; a child
that is not confirmed by the harness; a pull request from a repository outside the organization. A review, a mention, a
pasted URL, a failed or dry-run `gh pr create`, or a command whose result cannot be matched to one pull request is not a
creation. The last kind is only counted, on this computer, in the replay report.

Receipts are reported by the client. They show what happened on a computer, not who is on GitHub, and they grant nothing.

## Replaying history

`node opencode/replay.js` (in the `@bonez-io/opencode` package folder) looks again at the OpenCode sessions already on
this computer and sends the evidence that capture did not have when they ended. It uses only the OpenCode command line
(`session list`, `session export`), applies the same rules as live capture, and reconstructs nothing from message text.

```
node opencode/replay.js                      # a dry run: reads, reports, sends nothing, remembers nothing
node opencode/replay.js --apply              # sends, newest first, 25 sessions at a time
node opencode/replay.js --apply --limit 50 --days 120
node opencode/replay.js --recheck --apply    # ignores the checkpoint; still sends nothing twice
node opencode/replay.js --json               # the same report as JSON
```

- **Bounded:** at most 100 sessions per run (default 25), 365 days back (default 90), 500 listed, and an export budget.
  Sessions still running are left alone.
- **Resumable:** `--apply` keeps a checkpoint (`opencode-replay.json` beside the other capture state, holding session
  IDs and result words). Run it again to continue. Only a *conclusive* result is remembered as done: sent, already
  current, nothing to add, a child session, a fork, or nothing visible. Anything that depends on something that can
  change stays retryable: an unreadable export, a folder outside the capture scope, saving turned off, a moved session,
  a child that could not be read, the organization's repositories not known or a PR in a repository not connected yet,
  and a refused or failed upload. Retryable sessions are read again by a later run, after the sessions never tried, so a
  few that cannot be read never keep the others from being reached.
- **Stops on a refused sign-in:** when an upload is refused because the sign-in was (not for a server error or a refused
  storage address), the rest of the batch is left alone instead of tried and refused one by one; the report says so.
- **Idempotent:** a session whose evidence is unchanged is recognised and not sent, with or without the checkpoint.
- **Reported separately:** `unavailable` (a session or child that could not be exported or read), `excluded` (what
  capture's rules keep out: child sessions, forks, folders outside the capture scope, moved sessions, repositories
  outside the organization, unconfirmed children) and `ambiguous` (creations that could not be matched to one pull
  request, never sent).
- It does nothing when saving is off, the folder is outside the capture scope, or the sign-in needs reconnecting.

## Capture health

Capture runs in the background, so the plugin keeps a small local record (`health.json`) and tells the person when
something needs them. Four causes are told apart:

| Incident | When it opens | What the person is told |
|---|---|---|
| sign-in refused | the first refusal (401 or 403) from Bonez's own server, or a refused token refresh (a revoked or expired sign-in) | saving is paused; reconnect with `login` |
| uploads failing | three uploads in a row failed for a network, server or storage reason, including a 401 or 403 from the presigned storage address (an expired upload address, not a refused sign-in) | uploads keep being retried |
| import delayed | an accepted upload is still being read after 30 minutes | still waiting |
| import failed | the server says an accepted upload could not be read | check `status` |

Each incident is told **once**, however many attempts fail while it is open, and ends with **one** short "working again"
when the next upload (or import) succeeds. An incident that ends before it was shown is never shown at all. Silence is
not a failure: no sessions, no uploads and no answer from a server that does not report import status raise nothing.

After an upload is accepted, the plugin remembers its upload id. While some are unconfirmed it asks, at most every five
minutes, `POST /api/import/status` with `{ "upload_ids": [...] }`: only this computer's own pending ids for the current
sign-in, at most 20, each 32 lowercase hex characters (anything else is never kept or sent). The answer is
`[{ "upload_id", "state" }]` with `state` one of `uploading`, `processing`, `processed`, `partial`, `failed`; the plugin
reads nothing else and ignores rows for ids it did not ask about. It never requests the import history (`GET /api/import`),
which upload credentials may not read. A server that does not answer, or does not allow the request, changes nothing.
`status` prints the open incidents. It uses the sign-in's current token as it is and never refreshes it: with a token
that has run out, or a sign-in marked for reconnecting, it asks nothing.

Health belongs to one sign-in: the server, the organization and the account. When another sign-in takes over on this
computer, the earlier one's waiting upload ids, open incidents and unshown notices are dropped, never sent to the new
sign-in's server or shown to its user, and the new sign-in starts with none. A status request is sent only with the
sign-in its ids belong to, and an answer that arrives after the sign-in changed is not recorded.

In OpenCode the notice goes to the person's own (main) session once. A delegated session never takes it, and when OpenCode
cannot say which kind a session is, it stays for the next main session.

When telemetry is on (`BONEZ_TELEMETRY` is not `0` and the credential does not turn it off), the plugin counts each
incident change once: `{ "event": "capture_health", "harness", "version", "kind", "state" }` with `kind` one of
`refresh_rejected`, `upload_transient`, `ingestion_delayed`, `import_failed` and `state` `opened` or `recovered`. A server
that does not know the count ignores it.

## Testing safely

Every test that loads plugin code runs in a temporary `HOME`, with `BONEZ_CREDENTIAL_STORE=file` and fake `security` and
`secret-tool` helpers first on `PATH` that only log their arguments and fail (`tests/lib/isolated-env.mjs`). A test fails
if a helper was called. To run any command, and everything it starts, the same way:

```
./tests/with-isolated-env.sh ./tests/test_session_sync.sh
```

## Rollback

All fields are optional additions. To stop sending them, install the previous plugin version; servers ignore their
absence. The replay never runs on its own, and the checkpoint is a plain file that can be deleted.
