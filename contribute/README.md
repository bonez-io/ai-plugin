# bonez-contribute: share your coding sessions once, with no account and no install

A team admin shares a link from their Bonez server. A teammate opens it and runs the one command it shows:

```bash
curl -fsSL https://bonez.example.com/contribute/<token>/run | sh                # macOS, Linux
irm https://bonez.example.com/contribute/<token>/run.ps1 | iex                  # Windows PowerShell
```

The server's run script downloads this program for the computer's OS and CPU, checks it against `SHA256SUMS`, runs
it, and deletes it. The program:

1. asks the server which repositories the team works in, and how many days back to look (usually 30);
2. finds the Claude Code, Codex and Cursor sessions on this computer from that window whose working directory is
   a checkout of one of those repositories (any of its git remotes, ssh or https form, so a fork with the team's
   repository as `upstream` counts too). A session that ended a moment ago, or is still open, counts too: it goes as
   it is, and a later run sends it again if it grew. Sub-agent transcripts are part of their session and are not
   counted;
3. removes secrets on this computer (API keys, tokens, private keys, passwords, connection strings), with the same
   readers and redaction as the plugin's session capture;
4. says what it found and asks:

   ```
   Bonez · Acme
   Found 37 sessions in 4 Acme repositories (last 30 days). 112 others stay on your computer.
     github.com/acme/api  21
     …
   Secrets (API keys, tokens, passwords) are removed on this computer before anything is sent.
   Send them to Acme's Bonez? [Y/n]
   Sending… 37/37
   Done. 37 sessions sent to Acme's Bonez. Nothing was installed.
   ```

**What is sent:** each session's messages, the agent's replies and its tool calls and results, from the team's
repositories only, redacted. With them: a random id for this computer and, if set, your `git config user.email`
(it names you on the team's page). No host name.

**What is not:** sessions from any other folder, which stay on your computer; anything older than the window; any
file the session did not show the agent.

**What it leaves behind:** nothing installed and no settings written. One small file in the system's temporary
folder (`bonez-contribute-<hash>.json`) holds the random id and which sessions were sent with this link, so
running it again sends only what is new; the system clears it in time.

**Where it talks to:** only the server in `--gateway`, and the upload address that server hands back for each upload
(its storage).

## Options

```
bonez-contribute --gateway <server> --token <token> [--days N] [--yes] [--dry-run] [--machine-id <id>]
```

| Option | Meaning |
| --- | --- |
| `--gateway` | The team's Bonez server, `https://<host>` (plain `http` only for `localhost`). The run script passes it. |
| `--token` | The link's token. The run script passes it. |
| `--days N` | How far back to look, 1 to 365 (default: what the link says, else 30). |
| `--yes` | Send without asking. |
| `--dry-run` | Show what would be sent, and send nothing (not even the count). |
| `--machine-id` | The id the team's page gave this computer (8–64 of `A-Z a-z 0-9 - _`). The page's own command passes it, so the page shows this computer's progress. It replaces the remembered id, and the run starts counting afresh under it. |

Started without `--machine-id` (from a terminal, say), a run that will send prints the team's page for this computer,
`<page_url>?machine=<id>`, and opens it in the default browser (`open`, `xdg-open`, `start`). It opens it only where
there is a display: never in CI (`CI` set), over SSH, or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`;
`BONEZ_CONTRIBUTE_NO_OPEN=1` turns it off. A server too old to send `page_url` gets no link.

With no terminal to ask in (a coding agent's shell, CI) and no `--yes`, it is a dry run that says to add `--yes`.
Under `curl … | sh` its standard input is the script, so it asks on the terminal itself (`/dev/tty`).

The link's limits are totals: computers per link, and sessions and compressed bytes per computer across every run.
Each upload declares its sessions and compressed size, and the program counts what earlier runs from this computer
sent (in its temp file), so it does not send what the server would refuse.

What can go wrong, in plain words:

| Server answer | What the program does |
| --- | --- |
| `/info` says `available: false` (no uploader pinned yet), or 503 `contribute_unavailable` | "Sharing isn't switched on for this workspace yet…", exit 0 |
| 404, from any route | the link expired or was turned off |
| 413 `contribute_machines_cap` / `contribute_sessions_cap` / `contribute_bytes_cap` | the link's computer limit, or this computer's session or size limit; how many were sent before is said |
| 409 at `complete` | the upload is made once more; a second 409 stops with a message |
| 503 `contribute_ingest_unavailable` at `complete` | one more `complete` after a pause |
| 422 | reported as a bug in this program |
| 429, other errors, no connection | try again later |

Exit code 0 when it finished (sent, declined, dry run, nothing found, sharing not switched on), 1 on an error, 2 on
bad options.

## Run it from a clone

```bash
node contribute/bonez-contribute.mjs --gateway https://bonez.example.com --token <token> --dry-run
```

It needs Node 22.15 or later to read Codex sessions Codex compressed (the compiled program includes what it needs).

## Releases

The programs are GitHub release assets, never committed: release `contribute-v<version>` holds
`bonez-contribute-darwin-arm64`, `-darwin-x64`, `-linux-x64`, `-linux-arm64`, `-windows-x64.exe` and `SHA256SUMS`.
A Bonez server pins the version it downloads.

To cut one:

1. Set `VERSION` in `contribute/bonez-contribute.mjs` (semver) and merge that to `main`.
2. Run the workflow from `main`: `gh workflow run contribute-release.yml --repo bonez-io/ai-plugin -f version=<VERSION>`.

   It builds each program on its own kind of machine with `bun build --compile`, signs the macOS ones ad hoc, runs
   `--version` on each and the fixture upload suite against each compiled program (the POSIX browser-opener test is skipped on Windows), then publishes the release with
   `SHA256SUMS`. It refuses a version that is not the one in the program, or that was already released; a release is
   never marked "latest" (that stays the plugin's).
3. Point the server at it (its pinned uploader version).

To try a build locally: `bun build --compile --minify --target=bun-linux-x64 contribute/bonez-contribute.mjs --outfile
dist/bonez-contribute-linux-x64` (`dist/` is ignored), then `BONEZ_CONTRIBUTE_BIN=$PWD/dist/bonez-contribute-linux-x64
./tests/test_contribute.sh`.
