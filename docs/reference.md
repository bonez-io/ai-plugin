# Bonez plugin: reference

> The reference for the plugin's behaviour: sign-in, credentials, session capture, the write prompt, Windows. The
> install section is in the [README](../README.md); how the repository builds its plugins is in
> [CONTRIBUTING.md](../CONTRIBUTING.md). The per-harness folders are **generated** under `plugins/` from the sources;
> a path such as `plugins/codex/` below is the folder the build writes, never one to edit.

The official [bonez](https://bonez.io) plugin for AI coding tools — your organization's **System Model** delivered into whatever coding agent you already use, over MCP.

Bonez indexes your org's repos, tickets, PRs, docs, conversations, and people into one System Model (your organization's connected model of its code, tickets, people, services, agents and what they learned), plus the durable memories its agents accumulate. This plugin connects the System Model to your harness and teaches your agent how to use it well. It works against Bonez's own cloud and against **your own Bonez server** (for example <https://bonez.example.com>).

## Install

Install page: <https://gateway.bonez.io/mcp/install>.

**OpenCode 2 session capture:** install the server plugin from a release containing the OpenCode
adapter with `opencode plugin add 'github:bonez-io/ai-plugin#stable'`. For development, add the
absolute checkout directory to OpenCode's `plugins` array. `opencode plugin list` shows `bonez-capture`.
It uses this computer's Bonez session-saving settings and credential, independently of MCP sign-in.
On a completed or interrupted run, it saves the visible user and assistant conversation under the
OpenCode session ID. It skips subagents, attachments, tool output and reasoning. When saving is off
or the directory is outside your capture scope, it does not read the transcript.

In Claude Code (needs 2.1.292 or later):

```bash
claude plugin install bonez --marketplace https://github.com/bonez-io/ai-plugin#stable
```

For your own server, add `--config bonez_url=https://your-server` to that command.

To install into Claude Code, Codex and Cursor at once, open `https://<your server>/mcp/install` (for example <https://gateway.bonez.io/mcp/install>). It shows one command for your OS, pointed at your server; the script is plain text at the same address, so you can read it first. The server writes its own address into the plugin, because only Claude Code can ask for it at install time. Then sign in once per tool:

| Tool | Sign in |
|---|---|
| Claude Code | `/mcp`, pick `bonez`, **Authenticate** |
| Codex (CLI and ChatGPT app) | the script opens the browser; or `codex mcp login bonez` |
| Cursor | reload the window, then **Customize > MCPs > bonez > Authenticate** |

Then try:

```text
/bonez:recall
Search Bonez for how we handle webhook retries.
What breaks if I change <a symbol in this repo>?
/bonez:remember the deploy script lives in infra/, not the app repo
```

The last one saves a memory; the plugin asks you to approve every `save_memory` call (see [Write gate](#write-gate)).

### Native install per tool

Each tool installs the plugin natively and points at `gateway.bonez.io` by default:

```bash
claude plugin install bonez --marketplace https://github.com/bonez-io/ai-plugin#stable
codex plugin marketplace add bonez-io/ai-plugin --ref stable && codex plugin add bonez@bonez
```

Cursor: copy [`cursor/`](../plugins/cursor/) to `~/.cursor/plugins/local/bonez` (`%USERPROFILE%\.cursor\plugins\local\bonez` on Windows) and reload the window.

For your own server in Claude Code without the script, add `--config bonez_url=https://bonez.example.com` to the first command.

### Claude Code and an API key

OAuth is the default. For a machine with no browser, an admin of your server mints a key and you add the server yourself:

```bash
claude mcp add --transport http bonez https://bonez.example.com/mcp --header "Authorization: Bearer <key>"
```

The plugin ships its server **without** an `Authorization` header on purpose: Claude Code will not fall back to OAuth once any `Authorization` header is configured. If you use a key as well, you may see a second server named `plugin:bonez:bonez` that shows "needs authentication"; keep `bonez_url` equal to the URL in your `claude mcp add`.

## Updates

`stable` is the branch every install follows. A release is a tag (`v0.10.7`); the release workflow moves `stable`
to it once the server has every tool the plugin names (see [Releasing](../CONTRIBUTING.md#releasing)). To roll back:

```bash
gh workflow run promote.yml --repo bonez-io/ai-plugin -f version=0.10.7
```

| Tool | How it picks up a new `stable` |
|---|---|
| Claude Code | The install script turns on auto-update for the `bonez` marketplace (`extraKnownMarketplaces.bonez.autoUpdate` in `~/.claude/settings.json`). Claude Code refreshes it within ten minutes of your first message and prints `Plugin updated: bonez · Run /reload-plugins to apply`. Without the script: `/plugin`, **Marketplaces**, `bonez`, **Enable auto-update**. |
| Codex (CLI and app) | The marketplace is a git source, and Codex re-fetches git marketplaces on every start and reinstalls the plugins from them. Start a new session to use the update. By hand: `codex plugin marketplace upgrade bonez`. |
| Grok Build terminal | `grok plugin marketplace update` and `grok plugin update bonez`; Grok also looks for plugin updates when a session starts. |
| Grok Build desktop (formerly Cursor) | A copy in `~/.cursor/plugins/local/bonez` is never refreshed by the app. Re-run the install command. A plugin listed on its marketplace, or on a team marketplace with Auto Refresh, is updated by the app itself. |

Every plugin config except the frozen one in Anthropic's directory sends its version in an `x-bonez-plugin-version` header (CI holds it equal to the plugin
version). The gateway uses it to tell the agent, once per session, when the plugin is behind, which is the
update signal for a tool that cannot update itself.

### What is new in 0.12.0

- **One step to connect.** The installer, or the plugin's first session, opens the Bonez setup page. You sign in each coding tool and turn on session saving there; this computer then collects its key by itself, even if the terminal was closed (the next session start picks it up within 7 days). `connect` creates the pairing; with `BONEZ_PAIR` or `--pair` it joins the one Settings → Bonez Plugin made.
- **One installer screen.** `install-ui` draws the whole install on one screen, from the first tool to "All set", with a plain view for pipes and CI. Codex's sign-in link stays on screen until Codex signs in.
- **Session saving asks once, then stays out of the way.** The first session offers it with one click; `/bonez:capture` (Claude Code), `/bonez-capture` (Cursor) and `bonez-session-sync.mjs on|decline|status|backfill` everywhere. Backfill covers Claude Code, Codex and Cursor.
- **Fixes.** Cursor sessions in folders whose path has dots, spaces or underscores are found at session start. A Cursor sub-agent's transcript is never uploaded as its own session. Claude Code no longer calls `memory_recall` on every prompt (the hook's `once` was ignored by Claude Code); the session-start context asks the agent to recall when the work needs it.

### What is new in 0.11.2

- **Session capture uploads only what was said.** A Claude Code transcript is uploaded as the person's and the agent's own messages. Copies of requests, compaction summaries and text the app injected are left out, so a summary the agent wrote is no longer saved as something the person stated, and a first prompt no longer arrives twice. A message that is real content but was not typed by the person (from another session, a task notification, a schedule, the host app) is marked as such.
- **A slow session announce is logged.** The announce gives up after 4 seconds, under the hooks' own 5-second limit, instead of being cut with nothing written.

### What is new in 0.10.9

- **The session starts with its context.** The Bonez seed (your memories, work in flight, what is relevant to this repository) reaches the agent once per session, over the tool's own Bonez sign-in: in Codex a session-start hook adds it, in Claude Code and Cursor the agent is asked to call `memory_recall` when the work needs it.
- **Teammates see a session while it runs.** With session capture on and the repository in scope, Claude Code, Codex and Cursor tell Bonez the session started and which repository files it reads and edits, by repository-relative path only.
- **Capture says when it is off.** `status` gives the same answer everywhere and shows the last upload attempt and success; a failed upload logs its cause; Claude Code shows one line a day when capture is set up but not uploading.
- **Catch-up sends current work first.** Sub-agent transcripts are never uploaded as sessions, the catch-up and `backfill` go newest first, and a transcript written in the last 10 minutes waits until its session is quiet.

## Windows

Claude Code, Codex and Cursor run on Windows 11. Before the one command:

```powershell
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Oven-sh.Bun --exact --version 1.3.14
```

Afterwards restart the tool itself (Claude Code, Codex, Cursor), not only the terminal: a running program keeps the PATH it started with, so it cannot see what `winget` just installed. **Git for Windows** gives Claude Code its Bash tool, and Claude Code and Cursor run this plugin's write gate (a bash script) through it; without it writes go through unprompted and reads are unaffected. **Node 18+** runs the session and hook tools. Every `.sh`, `.mjs`, `.json` and `.md` in this repo is LF on Windows too (`.gitattributes`), because a CRLF shell script does not run.

Cursor's gate runs `bash ./hooks/gate-write.sh`, so `bash` must be on the PATH Cursor starts with, and it must be Git Bash, not the WSL launcher in `C:\Windows\System32`. Git for Windows' default PATH option adds only Git itself; choose *Use Git and optional Unix tools from the Command Prompt* or add `C:\Program Files\Git\bin` to PATH.

There is no `cursor --add-mcp '<json>'` line for Windows: Windows PowerShell 5.1 and cmd strip the inner double quotes of that argument. Use the **Add to Cursor** button on the install page.

**Check the machine.** From a clone of this repo, `tests\windows-client-checks.ps1` prints PASS / FAIL / SKIP, with evidence, for everything above (Git Bash, node, bun, the CLIs, the hash tool on the shared vectors, a push to a fake gateway on 127.0.0.1, the write gate under Git Bash). It makes no network call except to localhost:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\windows-client-checks.ps1
```

## Other clients and credentials

The Codex and Cursor legs ship pointing at Bonez's own cloud (`gateway.bonez.io`) and are written for that default; for your own Bonez server, change the URL as noted in each.

### OpenAI Codex

Codex installs this as a plugin (skills and the MCP server together), from the CLI or the ChatGPT desktop app, which share `~/.codex`:

```bash
codex plugin marketplace add bonez-io/ai-plugin --ref stable
codex plugin add bonez@bonez
codex mcp login bonez
```

The plugin's [`plugins/codex/.mcp.json`](../plugins/codex/.mcp.json) pins the sign-in to the Bonez CLI app with the `bonez:*` scopes: Codex asks only for OpenID scopes unless told, and its own client is not one every Bonez server's login knows. It names Bonez's hosted service and its client; for any other server the install page writes Codex's `config.toml` with that server's address and client (see [Which sign-in client](#which-sign-in-client)). To add only the server by hand, paste [`plugins/codex/config.toml`](../plugins/codex/config.toml) into `~/.codex/config.toml` (`$HOME\.codex\config.toml` on Windows).

Guidance ports:

- [`plugins/codex/skills/`](../plugins/codex/skills/) — the same skills, ported ~verbatim, because Codex
  supports the same on-demand `SKILL.md` format Claude Code does. Copy the directory to `~/.agents/skills/`
  (user-wide) or `<repo>/.agents/skills/` (checked into a repo) — **not** `~/.codex/skills`, a common but
  wrong guess.
- [`plugins/codex/prompts/`](../plugins/codex/prompts/) — the plugin's commands, ported from `commands/`. A
  plugin install does not register them as commands: copy to `~/.codex/prompts/` (top-level `.md` files only).
  Upstream marks custom prompts deprecated in favor of skills; included anyway since they still work today.

**Write approval.** Codex asks you before every `memory_save` call and every `rules_write` call.
The plugin's [`plugins/codex/.mcp.json`](../plugins/codex/.mcp.json) sets `approval_mode = "prompt"` on both tools
(`"tools": { "memory_save": { "approval_mode": "prompt" }, "rules_write": { "approval_mode": "prompt" } }`),
and Codex's own prompt is the gate. Two differences from the Claude Code and Cursor gate:

- **Per tool, not per argument.** Reads are separate tools (`rules_read`, `system_model_*`), so they never
  prompt.
- **No hook.** A Codex `PreToolUse` hook can only allow or deny a call: `permissionDecision: "ask"` is
  parsed but not supported, so a hook cannot reproduce the Claude Code ask. The plugin ships none for this.
  `BONEZ_MCP_GATE_DISABLE` therefore has no effect on Codex.

The values of `approval_mode` are `auto` (the default: Codex decides), `prompt` (asks before every call
to the tool), `writes` (asks for tools not marked read-only) and `approve` (**runs the tool without
asking**, so never use it as a stop). `vendor_write`, which no leg's gate covers (see
[Vendor operations](#vendor-operations)), is not in the plugin's file; the same `prompt` stanza,
commented out in [`plugins/codex/config.toml`](../plugins/codex/config.toml), is the optional hard stop for it. A server
added by hand from `plugins/codex/config.toml` has no prompts until you uncomment the stanzas there.

### Grok Build desktop (formerly Cursor)

The app was renamed; its folders, commands and ids below still say Cursor. Cursor has its own plugin marketplace, and this repo is a Cursor plugin — one
install brings the MCP server, the shared skills, an always-apply rule, the commands, and the write gate.
`plugins/cursor/mcp.json` carries a literal `https://gateway.bonez.io/mcp` URL and pins Bonez's own OAuth client (Cursor expands no `${VAR}`); the install page's script copies it and swaps in its server's address and client (see [Which sign-in client](#which-sign-in-client)). By hand, edit its `url` and `auth.CLIENT_ID`; that path has not been tested here.

**From the marketplace** (once listed): Command Palette -> `Cursor: Open Plugin
Marketplace`, search **bonez**, Install. Or `/add-plugin` in Agent chat, or
**Customize -> Install** to pick project or user scope.

**Before it is listed**, install it as a team marketplace or locally:

- **Team marketplace** — Dashboard -> Plugins -> **Team Marketplaces** ->
  **Add Marketplace** -> *Import from Repo*, pointed at
  `bonez-io/ai-plugin`. The repo root carries
  [`.cursor-plugin/marketplace.json`](.cursor-plugin/marketplace.json), which is
  what Cursor indexes. Set **Marketplace Access**, pick a distribution mode
  (*Default Off* / *Default On* / *Required*), and optionally **Enable Auto
  Refresh** — that needs the Cursor GitHub App on the repo and re-indexes at
  most once every 10 minutes.
- **Locally** — clone into `~/.cursor/plugins/local/` and reload Cursor.

Then run `/bonez-recall`. The first tool call opens the browser sign-in — no
key to mint, same OAuth-by-default install as the Claude Code leg.

The plugin lives in [`cursor/`](../plugins/cursor/) and uses Cursor's default paths, so
every part is discovered without configuration:

| Part | Path | What it is |
| --- | --- | --- |
| Manifest | `plugins/cursor/.cursor-plugin/plugin.json` | name, version, author |
| MCP server | `plugins/cursor/mcp.json` | OAuth by default |
| Skills | `plugins/cursor/skills/` | the same `SKILL.md` files as `skills/`, rewritten for a harness with no `${CLAUDE_PLUGIN_ROOT}` variable (CI-enforced) |
| Rule | `plugins/cursor/rules/bonez.mdc` | an always-apply rule (`alwaysApply: true`): reach for Bonez before non-trivial work, suggest loops for recurring work (see [Proactive use](#proactive-use)) |
| Commands | `plugins/cursor/commands/` | the plugin's commands, renamed `/bonez-<name>` |
| Tools | `plugins/cursor/bin/` | byte copies of the session-capture and recall helpers (CI-enforced) |
| Write gate | `plugins/cursor/hooks/hooks.json` | `beforeMCPExecution` -> `bash ./hooks/gate-write.sh` |
| Logo | `plugins/cursor/assets/logo.svg` | the bonez mark, declared as `"logo"` in the manifest |

`plugins/cursor/hooks/gate-write.sh` is a byte copy of the root `hooks/gate-write.sh`,
not a shim to it. A marketplace install copies the plugin directory **on its
own** — there is no repo behind it — so a hook reaching `../../hooks/` fails to
exec, and Cursor fails open, which means writes would go through unguarded. CI
pins the copy and runs the gate from a standalone directory to prove it.

Every hook command is spelled `bash ./hooks/<script>`, never the bare script path.
On Windows, Cursor hands a bare `.sh` path to the shell, and Windows opens it
through the Git Bash *file association* — a visible mintty window running
`bash --login -i <script>`, whose stdin is the terminal rather than Cursor's
pipe. The gate's `cat` then waits on the keyboard forever, the window never
closes, and (holding files open inside the plugin directory) blocks every
later uninstall or update. The `timeout` cannot reach that detached window.
Naming the interpreter runs the script in-process over stdio on every OS; where
`bash` is not on PATH the spawn fails and Cursor fails open (no gate, no
window), which is the right side to fail on.

**The write gate works here**, as a hook. Cursor's
`beforeMCPExecution` genuinely supports `permission: "ask"`, so `memory_save` calls and `rules_write`
calls get the same approval prompt Claude Code gives them; reads pass through
untouched. (Codex asks too, through a per-tool setting; see
[OpenAI Codex](#openai-codex).)

Two details the gate has to absorb, because Cursor's own sources disagree:

- **Who identifies the server.** The [hooks
  docs](https://cursor.com/docs/agent/hooks) document `mcp_server_name`; the
  published `cursor-hooks` types carry `url`/`command` and no server name at
  all. The gate accepts *any* of `mcp_server_name`, `url`, or a flattened
  `mcp__bonez__…` tool name — requiring only the first would mean the gate
  silently never fires on a build that omits it.
- **Response casing.** The types declare `userMessage`/`agentMessage`; the docs
  page prints `user_message`/`agent_message`. Both spellings are emitted, since
  an unknown key is ignored either way. `permission` — the field that actually
  gates the call — is agreed by both.

**OAuth.** `plugins/cursor/mcp.json` pins `auth.CLIENT_ID` to the **Bonez CLI** Auth0
application rather than letting Cursor register its own client. It is the one of
Bonez's hosted service; a server whose sign-in uses a different Auth0 tenant gets
its own through the install script (see [Which sign-in client](#which-sign-in-client)).

Dynamic client registration creates **third-party** clients, and an Auth0
tenant caps how many it holds. Once the cap is reached a registration returns
`403 — You reached the limit of entities of this type for this tenant`, and
Cursor then shows an Authenticate button that does nothing: no browser, no
error. Pinning a first-party client avoids the cap altogether.

That application needs both of Cursor's fixed callbacks under **Allowed
Callback URLs**, and **Authorization Code** among its grant types, next to the
Device Code grant that session capture uses:

```
http://localhost:8787/callback                      (desktop app)
https://www.cursor.com/agents/mcp/oauth/callback    (web / Cursor Agents)
```

Worth knowing when debugging: an existing install keeps working indefinitely off
its refresh token, so "it works in Codex" says nothing about whether a NEW client
can connect.

**Session capture** works in Cursor too: see [Session capture](#session-capture), Cursor leg.

### Branding

The bonez mark ships wherever a manifest has somewhere to put it:

- **Cursor** — `"logo": "assets/logo.svg"` in the plugin manifest. It is an
  opaque tile (bonez paper ground, ink mark) rather than a bare glyph, because
  marketplace cards render on light *and* dark and are often rasterised, so a
  `prefers-color-scheme` trick inside the SVG cannot be relied on.
- **MCP registry** — `icons[]` in [`server.json`](server.json), one entry per
  `theme`, pointing at the light/dark marks already served from
  `console.bonez.io`. The registry schema requires an **HTTPS URL**, so these
  cannot be repo-relative paths.
- **Claude Code** — nothing to wire: its `plugin.json` / `marketplace.json`
  schemas document no icon, logo, or image field. `assets/` still carries the
  bare `bonez-mark-{light,dark}.svg` for the day one appears.

### Which sign-in client

Every sign-in that is not Claude Code's (Codex, Cursor, OpenCode, the push tool, session capture) uses the
**Bonez CLI** application of the Auth0 tenant your server signs in with. Bonez's hosted service uses
`qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm`; a self-hosted or separate Bonez server whose sign-in uses a different Auth0
tenant names its own CLI client in `/auth/config`, and the shipped id means nothing to that tenant. The sign-in
service itself (the Auth0 domain) is never in the plugin: every client finds it in the server's
`/.well-known/oauth-protected-resource` metadata.

- **The push tool and session capture ask the server.** They read the server's public `/auth/config` and use
  `auth0.cli_client_id` when its `auth0.domain` is the sign-in service the metadata named. A server that names
  none (an older server, or one on the shipped client's tenant), or does not answer within 5 seconds, gets the
  shipped one. `BONEZ_CLIENT_ID` (push) and `BONEZ_OAUTH_CLIENT_ID` (capture) override both. The client is saved with the
  sign-in, and every refresh uses it. The code is in `bin/lib/client-id.mjs`.
- **The static MCP configs cannot ask.** Codex and Cursor read [`plugins/codex/.mcp.json`](../plugins/codex/.mcp.json) and
  [`plugins/cursor/mcp.json`](../plugins/cursor/mcp.json) as they are and expand no variables in them, so both name Bonez's hosted
  service and its client. The install page's script (`<server>/mcp/install`) puts the server's own client where
  it writes a copy: it swaps the shipped id in Cursor's copy of `plugins/cursor/mcp.json`, and for any server other than
  `gateway.bonez.io` it writes a `[mcp_servers.bonez]` entry, with the server's client, into Codex's `config.toml`,
  which replaces the plugin's entry. `plugins/codex/.mcp.json` itself is never rewritten: Codex installs it from this
  repo and fetches it again on every start.
- **[`plugins/cursor-directory/mcp.json`](../plugins/cursor-directory/mcp.json) is for `gateway.bonez.io` only.** It is the copy the Cursor
  Marketplace installs: the script never touches it, Cursor reviews it by hand, and CI holds its URL to
  `https://gateway.bonez.io/mcp`. The shipped client is the right one for that URL. People on another server
  install from that server's install page, which copies `cursor/`.

`tests/client_id.test.mjs` holds every static config to the one shipped id, so the script's swap always finds it.

### Headless / CI: API key instead

OAuth needs a browser, so CI runners, remote boxes, and servers without OAuth use an API key
minted by an admin of your Bonez server (in the Bonez console under **API keys**; on Bonez's own
cloud, [console.bonez.io](https://console.bonez.io)). Add the header yourself — the shipped
`.mcp.json` deliberately omits it, because Claude Code will not fall back to OAuth once *any*
`Authorization` header is configured, even one that resolves empty:

```bash
export BONEZ_API_KEY=bnz_...
claude mcp add --transport http bonez https://<your server>/mcp \
  --header "Authorization: Bearer ${BONEZ_API_KEY}"
```

On Windows PowerShell:

```powershell
$env:BONEZ_API_KEY = "bnz_..."
claude mcp add --transport http bonez https://<your server>/mcp --header "Authorization: Bearer $env:BONEZ_API_KEY"
```

### Raw MCP (any client, no plugin)

Any MCP client that speaks OAuth discovery: point it at your server's streamable-HTTP endpoint
(`https://<your server>/mcp`; Bonez's own cloud is `https://gateway.bonez.io/mcp`) with no
`Authorization` header and let it 401 into the browser flow. Clients that don't: same endpoint,
`Authorization: Bearer <key>` header. The server also serves its own install page at
`https://<your server>/mcp/install`.

### Environment

| Variable | Purpose |
| --- | --- |
| `BONEZ_API_KEY` | Personal Bonez API key (`bnz_…`). Optional — used by the Codex `bearer_token_env_var` example and the CLI snippet above, and by `bin/bonez-plugin-push.mjs` (a `plugins`-scope key, optional: see [Publishing a plugin](#publishing-a-plugin)); the Claude Code plugin itself never reads it. |
| `BONEZ_URL` | Your Bonez server (for example `https://bonez.example.com`; a trailing `/mcp` is dropped, a bare host gets `https://`). Read only by `bin/bonez-plugin-push.mjs` (`--server <url>` says the same and wins); no default, so a key or a sign-in is never sent to a server you did not name. |
| `BONEZ_CLIENT_ID`, `BONEZ_NO_BROWSER` | `bonez-plugin-push` only: the OAuth application it signs in as (default: the Bonez CLI client your server names, else the shipped one; see [Which sign-in client](#which-sign-in-client)), and `1` to not try to open a browser (the address and the code are printed either way). |
| `BONEZ_OAUTH_CLIENT_ID` | Session capture's `login` only: the OAuth application it signs in as, with the same default as `BONEZ_CLIENT_ID`. Set empty, `login` refuses and points at `install <key>`. |
| `BONEZ_ALLOW_HTTP` | Set to `1` to let `bonez-plugin-push` use a plain-`http` server on a private network (the key then travels unencrypted). Not needed for `https` or `localhost`. |
| `BONEZ_MCP_URL` | No longer read by `.mcp.json` — set the plugin's `bonez_url` option instead (see Install). [Session capture](#session-capture) still reads it, when `BONEZ_GATEWAY_URL` is unset. |
| `BONEZ_MCP_GATE_DISABLE` | Set to `1` to disable the write permission prompts of the Claude Code and Cursor hook (headless/CI runs). Codex's prompts come from `approval_mode` in `plugins/codex/.mcp.json` and ignore it. |
| `BONEZ_SESSION_SYNC` | Set to `0` to disable [session capture](#session-capture) without uninstalling. |
| `BONEZ_ORG_SCOPE` | Set to `0` to stop checking whether a folder's repository is one of your organization's (see [Another organization's repository](#another-organizations-repository)). |
| `BONEZ_GATEWAY_URL` | The Bonez server [session capture](#session-capture) talks to: Bonez's cloud, your workspace's own Bonez server, or a local one (`https://<host>`, or `http://` on this machine). Falls back to `BONEZ_MCP_URL` with `/mcp` stripped, then the server you installed from, then the server your capture key or sign-in is for, then `https://gateway.bonez.io`. A key or sign-in is only ever sent to its own server (see [The server you configured, and no other](#session-capture)). |

### API key scopes

`read` / `read+memory` / `read+write` are nested tiers for the MCP tool surface (`/mcp`).
`sessions` is a separate, disjoint lane for the [session capture](#session-capture) uploader's
calls (`/api/import/presign`, `/api/import/{id}/complete`, and `POST /api/import/status` for the ids of its own uploads, never the import history) — it never reaches `/mcp`, and an
MCP-scoped key never reaches the import routes. `plugins` is a third such lane, for [publishing a plugin](#publishing-a-plugin) without a browser. Mint the smallest one that covers what you need:

| Scope | Unlocks |
| --- | --- |
| `read` | Everything read-only: `system_model_schema`, `system_model_query`, `system_model_search`, `system_model_fetch`, `system_model_history`, `memory_recall`, `rules_read`, `vendor_search`, `vendor_info`, `vendor_read` and `vendor_status`. On older servers it also runs vendor writes: see the note below. |
| `read+memory` | `read`, plus `memory_save`. A read-only key gets `memory_scope_required`. |
| `read+write` | Everything: `read+memory`, plus `rules_write` and `vendor_write`. Rules bind every session in the org — hand these keys out deliberately. |
| `sessions` | Only `bonez-session-sync.mjs install` needs this. Reaches the session-import routes and nothing else — not `/mcp`, not the console. |
| `plugins` | Only `bonez-plugin-push.mjs` needs this, and only for CI or a machine without a browser: signed in, it needs no key. Reaches plugin upload and the plugin list and nothing else — not `/mcp`, not the rest of the console. An org admin mints it, and it stops working the moment its owner is no longer an admin: uploading a plugin deploys code onto your computers. |

**On older servers, released before the vendor-scope fix, the vendor tools ignore the key's scope**: those servers check scope for rule and memory writes only, so a `read` key, or an OAuth token granted only `bonez:read`, can still run an operation that writes to a vendor (a Slack message, a GitLab note, a Linear issue). A read-only key is not a read-only guarantee for the vendor operations in the systems your organization connected on such a server; newer servers refuse `vendor_write` without the write scope (`write_scope_required`). See [Vendor operations](#vendor-operations).

## The tools

One loop: **`system_model_search` → `system_model_schema` → `system_model_query` → `system_model_fetch`**, plus rules, memory and the vendor tools. Tool names are lowercase letters, digits and underscores.

| Tool | What it does |
| --- | --- |
| `system_model_schema` | The System Model's live schema and how to work with it: an overview, one record type's detail, `find` for a matching sub-schema plus worked catalog queries, or a generated `guide`. Call it before guessing a record type, field, link type or query name. |
| `system_model_search` | Find starting records by keywords plus meaning. Each result is a `~hex` handle with its attached-memory count. |
| `system_model_query` | Run a read-only BGQ query, or a stored catalog query by `name`; `at` reads the past. Memories cannot be queried. |
| `system_model_fetch` | Read one record in full — a handle, record key or URL — with provenance, linked records and its attached memories; reads a memory by its `m:…` id. |
| `system_model_history` | Who changed what in the System Model, and when: one record's history, one commit's diff, or the change feed. |
| `memory_recall`, `memory_cite` | Recall the caller's memories and work in flight; cite the saved memories an answer used. |
| `memory_save` | Typed memory operations — `remember`, `revise`, `claim`, `link`, `unlink`, `close` (and `note`); no delete. Needs the `memory` scope. Prompt-gated by this plugin. |
| `rules_read` | List and get the org's standing rules and slash commands. |
| `rules_write` | Save, update or delete binding guidance mounted into every session — write conservatively (prompt-gated by this plugin; needs a `read+write` key). |
| `vendor_search`, `vendor_info`, `vendor_read`, `vendor_write`, `vendor_status` | The vendor flow: find an operation (`vendor_search`, which lists the connected systems and returns no input schema), read its description and input schema (`vendor_info`), run it with `vendor_read` if it only reads or `vendor_write` if it changes state (each refuses the other's operations and names the right tool), and check a run that waits with `vendor_status`. The vendor systems are the ones your org has connected: GitHub, GitLab, Jira, Linear, Monday, Sentry, Slack, Discord and databases. Operations act as the signed-in user. **`vendor_write` is not gated by this plugin, and older servers do not check its key scope**: see [Vendor operations](#vendor-operations). |

A Bonez server also lists Slack-conversation tools (`send_message`, `read_thread`, and
others). They only work inside a Slack conversation turn and are refused for any other credential, so the
skills never use them.

### Write gate

`hooks/gate-write.sh` is a `PreToolUse` hook: Claude Code asks you before **every `memory_save` call** (every op
is a write; a `preflight` or `dry_run` asks too) and before **every `rules_write` call**. Reads, `rules_read`
included, pass through untouched. `BONEZ_MCP_GATE_DISABLE=1` turns the prompts off for headless runs (PowerShell: `$env:BONEZ_MCP_GATE_DISABLE = "1"`). On Windows the hook is `bash "<plugin root>/hooks/gate-write.sh"`, run by Git Bash (see [Windows](#windows)).

Codex has no hook for this and does not need one: its plugin sets `approval_mode = "prompt"` on `memory_save` and `rules_write` in `plugins/codex/.mcp.json`, so Codex asks before every call to either (see [OpenAI Codex](#openai-codex)).

In a checkout of a repository your Bonez organization does not have (see the next section), the gate **refuses**
both calls instead of asking, with the reason, so nothing from that repository is written into your organization.

### Another organization's repository

One Bonez sign-in serves every folder on the computer, but a folder can be a checkout of a repository that belongs
to someone else: a client's, a demo organization's, an open-source project. Bonez's records and memories are
your organization's, so in such a folder the plugin keeps the two apart:

- **Session capture** does not upload its sessions or announce them live (`sync.log` says why, and `status`
  shows the verdict for the folder it runs in).
- **The recall hooks** send nothing to the server (not the prompt, not file paths) and tell the agent once, at the
  start and on the first prompt, that Bonez's tools are not for this folder. OpenCode gets the same notice.
- **The write gate** (Claude Code and Cursor) refuses `memory_save` and `rules_write`.

A folder is your organization's when any of its git remotes (ssh or https, a fork's `upstream` too) is one of the
repositories the server lists for your organization (`GET /api/me/repositories`, open to any credential of a
member). The plugin asks with session capture's credential, or the hooks' own read credential, and keeps the list
for 10 minutes; if the server cannot be reached it uses a list up to a day old, and after a failed lookup it waits
5 minutes before asking again. When it cannot be told, nothing changes: a folder that is not a git checkout or has
no remote, an organization with no repository connected yet, a server from before that route, or no list at all.
To use Bonez in such a repository, an admin connects it to the organization. `BONEZ_ORG_SCOPE=0` turns the check off.

### Vendor operations

`vendor_search`, `vendor_info`, `vendor_read`, `vendor_write` and `vendor_status` are the vendor operations in the systems your organization connected, the same ones the Bonez chat agent uses, served over MCP. The `using-vendor-operations` skill teaches the flow: `vendor_search` first, an `operation_id` copied from its result (never guessed), `vendor_info` for the operation's input schema, `vendor_read` or `vendor_write` (whichever `vendor_search` names) with the operation's own `input`, and `vendor_status` for an `invocation_id` a result carried. If the org has not connected a vendor, the skill has the agent say so rather than work around it.

**What is not guarded.**

- **No write gate.** The write gate above does not cover `vendor_write`, on any leg. The server has its own approval step for a write that waits (`vendor_status` checks it), and the plugin's own publish tool runs through `vendor_write`, so a prompt here would fire on every push. `tests/test_gate.sh` pins the boundary.
- **The skill is an instruction, not a guard.** It tells the agent to describe in words, and wait for a yes, before any `vendor_write`. A model can still get that wrong. For a hard stop, leave `mcp__plugin_bonez_bonez__vendor_write` off your Claude Code allow-list, so its default permission mode asks on every call, or, on Codex, uncomment the `vendor_write` `approval_mode = "prompt"` stanza in [`plugins/codex/config.toml`](../plugins/codex/config.toml).
- **Older servers, released before the vendor-scope fix, do not check the key's scope for vendor operations** (see [API key scopes](#api-key-scopes)). On such a server, mint keys with that in mind: any key that reaches `/mcp` can run a write on every vendor your org has connected, as the user who owns the key.

**Agents, runs and sessions.** A server with the first-party `bonez` vendor serves them through the same tools. Reads: `bonez.agent.list.v2`, `bonez.agent.read.v2`, `bonez.trigger.list.v1`, `bonez.trigger.options.v1`, `bonez.run.list.v1`, `bonez.run.read.v1`, `bonez.session.list.v1`, `bonez.session.read.v1`; `/bonez:loops` lists them. Writes (they need the `write` scope; the skills ask first): `bonez.agent.create.v2` (with triggers: a schedule, a Linear or GitHub event, a person), `bonez.agent.update.v1` (edit, pause, retire), `bonez.agent.run.v2` and `bonez.session.bind.v1`. On an older server `vendor_search` with vendor `bonez` returns nothing and the skill tells the agent to say so.

## Skills and commands

Judgment for using the public tools well, written once in `skills/` and ported for each harness: when to recall
what the team already saved, when to offer to save something new, how to search the System Model for prior art
and owners, when to suggest a Bonez loop for recurring work, how to build, test and debug one, and how to pull the team's rules into a review.
Each skill's description states the moment to use it in plain words, so the agent reaches for Bonez without
being asked.

Commands wrap the same tools for a person to call directly: `/bonez:recall [topic]`, `/bonez:remember <fact>`,
`/bonez:loops [name]` and `/bonez:setup [status|login|enable|disable]` on Claude Code; the same four on Codex as
`/prompts:recall`, `/prompts:remember`, `/prompts:loops` (Codex has no `setup`, since that needs the plugin's own
`bin/`; use `codex mcp login bonez` instead); and `/bonez-recall`, `/bonez-remember`, `/bonez-loops` and
`/bonez-setup` on Cursor. `setup` ships in the full builds only, since the directory builds carry no `bin/`.

The skills and commands are byte-identical across the three full builds, except where a harness has no
`${CLAUDE_PLUGIN_ROOT}` variable: there the build rewrites that path to `<plugin folder>` with a note on where
that folder actually is (see [How the plugins are built](../CONTRIBUTING.md#how-the-plugins-are-built)).
`tests/legs.test.mjs` pins that rewrite and that every description is non-empty and under 1000 characters.

## Session capture

Your Claude Code, Codex and Cursor conversations already hold everything the harness itself
learns from — what you tried, what broke, what you decided. This plugin can capture them into the same
`bonez` System Model the desktop app's manual "Import history" feature feeds, so the org
learns from them too. It is **off until you say yes**: on a machine where it was never set up, a
session start opens a setup page in the browser once. One click there turns it on for every repo on
the machine. The step-by-step guide, with a test of both backfill and live capture, is
[docs/session-capture.md](docs/session-capture.md).

**The setup page (`connect`).** `bonez-session-sync.mjs connect [--opener <tool>] [--no-open] [--detach]`
asks the Bonez server for a one-time setup link, opens it in the browser (`open`, `xdg-open` or
`start`; `--no-open` or `BONEZ_CONNECT_NO_OPEN=1` only prints it), and waits up to 30 minutes for the
answer. The page lists the tools found on this machine (Claude Code, Codex, Cursor, OpenCode, the Claude
app) and how many sessions from the last 14 days could be added. When the person turns session saving
on there, the server hands this machine a sessions-only key once; `connect` saves it like
`install <key> --global` and, if they asked for it, uploads the last 14 days' sessions
(`backfill --since-days=14` does the same by hand). While those upload, it tells the page how many it found
and how many are sent (`POST /connect/pairing-progress`, at most once a second and once at the end with `done: true`, with the
pairing's own code and secret); a failed report is logged and never stops the upload, and a server without that
route is not asked again. "Not now" saves nothing. `--detach` runs all of
this in a background process that writes only to `sync.log`. The first session start on a machine with
no capture settings runs `connect --detach` once and shows "Bonez opened a setup page in your browser to
finish connecting. If it did not open: <link>"; it never runs again on that machine, after `decline`,
with `BONEZ_CAPTURE_OFFER=0`, or when the server address is not a plain `https` address. If the server has no setup page
(an older gateway), nothing is shown and the offer below takes over.

**The offer (Claude Code, Codex, Cursor).** When no capture settings exist on the machine and the
setup page was already opened once, a session start shows one line: "Bonez can save your coding sessions to your team's Bonez … Turn it on with one
click: <link> — Not now: ignore this. Never: /bonez:setup disable". A background process has already
started the same device sign-in `login` uses; approving the link is all it takes, and the next
session start says "Bonez session capture is on" once. It asks at most once a day for the first three
times, then once a week, and never again after `decline` (`/bonez:setup disable`). It never asks when
settings exist (capture on, or switched off on purpose), with `BONEZ_CAPTURE_OFFER=0` (for CI and
shared machines), or when the server address is not a plain `https` address. Claude Code and Codex
show the line to you directly (Codex shows hook messages only after you trust the plugin's hooks in
`/hooks` or **Review hooks**). Cursor has no such field at session start, so its agent is asked to
repeat the line in its first reply.

**The server you configured, and no other.** Capture works with any Bonez server: Bonez's cloud, or your
workspace's own Bonez server. Everything goes to that server: the setup page's pairing, the sign-in (the
server's `/.well-known/oauth-protected-resource` names its authorization server, and its `/auth/config` the
client), the key it hands out, and the uploads (`/api/import/presign`, the upload address it returns, and
`/api/import/<id>/complete`, and `POST /api/import/status` for its own pending upload ids). Redaction happens on this machine first, wherever the session goes. The server is,
in order: the plugin's `bonez_url` option (Claude Code), `BONEZ_GATEWAY_URL`, `BONEZ_MCP_URL` (minus `/mcp`),
the server you installed from (the install script tells the plugin, and `connect` remembers it in
`~/.bonez/session-sync/server.json`, so the Codex and Cursor hooks, which have no server option, use it too),
the server your key or sign-in is for, and last `https://gateway.bonez.io`. `status` says which one and why.

A key or sign-in records the server it came from and is only sent there. If the server address changes to
another one, nothing is sent, Bonez's cloud included: uploads, live sessions and `backfill` stop, and the
notice and `status` name both servers until you turn capture on again for the new one. A key or sign-in saved
before they recorded their server goes only to Bonez's own servers (`gateway.bonez.io`, `qa.gateway.bonez.io`)
or this machine, the only places capture could be set up then. `login`, `install`, `on`, `connect` and
`backfill` refuse an address that is not plain `https://<host>` (no path, user name or password; `http` only
for `localhost`), and write nothing.

**What it does:** at the end of a matching session (Claude Code's `SessionEnd`; Codex's
`SessionEnd`, plus its `SessionStart` as a durable fallback for sessions that crashed or hit
Codex's tight `SessionEnd` timeout before it could fire; Cursor's `sessionEnd`), a hook hands
the transcript to
`bin/bonez-session-sync.mjs`, which detaches to a background process immediately — the hook
itself never makes a network call and is invisible either way: it never prints anything and
never fails the harness's hook check. The background process parses and scrubs the transcript
on-device (secrets — API keys, tokens, private keys, passwords, connection strings — are masked
*before* anything leaves the machine), then uploads one conversation through the same
presign → PUT → complete pipeline the desktop importer uses. v1 captures conversations only —
not `CLAUDE.md`, auto-memories, commands, or subagents (those change on a different cadence; a
separate follow-up).

**Turn it on by hand (once per machine):** `/bonez:setup enable` in Claude Code, `/bonez-setup enable` in
Cursor, or in a terminal:

```bash
bonez-session-sync.mjs on                           # prints the link and returns; every repo
bonez-session-sync.mjs login --repo /path/to/repo   # waits in the terminal; repeat --repo for more
bonez-session-sync.mjs login --global               # waits in the terminal; every repo on this machine
```

That opens a browser, you sign in the same way you did for the MCP server itself — GitHub,
Google, or any other bonez login — and approve. Nothing to mint, nothing to paste.

The uploader runs its **own** OAuth rather than borrowing the one your coding agent holds,
because it has to: the hook is a separate OS process with no access to the MCP client's
keychain, and that client's token is pinned to `POST /mcp` anyway. So it does the device
flow (RFC 8628), which exists precisely for the case where the program asking for a token
isn't the one the human authorizes in. The token it gets is scoped to `bonez:sessions` —
upload-only. The gateway refuses it on `/mcp`, so this credential cannot read the System Model even
though it sits on your disk. It signs in as the Bonez CLI client the gateway names (see
[Which sign-in client](#which-sign-in-client)).

Run from inside a Claude Code session with this plugin enabled, `bin/` is on the Bash tool's
`PATH`, so the bare command above works; otherwise invoke it by its full path (`node
<plugin-root>/bin/bonez-session-sync.mjs login ...`). On Windows always use the second form, in
PowerShell: `node "$HOME\.claude\plugins\...\bin\bonez-session-sync.mjs" login --global`
(Windows does not read the `#!` line; the credential lives in `%USERPROFILE%\.bonez\session-sync\`,
protected by your profile's ACLs, since `chmod` is not enforced there). With no `--repo` given, `login` scopes
capture to whatever directory you ran it from, and prints exactly what uploads, where it
goes, and who can read it before anything is captured.

**Headless / CI**, where there's no browser to sign in with: mint a sessions-scoped key in
[console.bonez.io](https://console.bonez.io) under **API keys** (scope = *Session capture*)
and use `install` instead. Same two-lane shape as the MCP server itself.

```bash
bonez-session-sync.mjs install bnz_... --global
```

| Command | Does |
| --- | --- |
| `on` | Print the one-click link and return at once; a background process turns capture on (every repo) when you approve. Withdraws an earlier `decline`. What `/bonez:setup enable` runs. |
| `decline` | Capture off, and no more offers. What `/bonez:setup disable` runs. |
| `login [--repo <path>]... [--global]` | Browser sign-in, then turn capture on. Repo-scoped by default; `--global` captures every repo on this machine. Also re-authorizes an existing install. |
| `logout` | Discard the credential and stop capture. |
| `install <bnz_...key> [--repo <path>]... [--global]` | The headless lane: store a sessions-scoped key (mode 600) and turn capture on. Same scope options. |
| `status` | Enabled/disabled, which credential, scope, repos, sessions synced so far, the folder the Claude Code hook reads its settings from (and whether they were found there or through the fallback), and the time and result of the last upload attempt and of the last successful one. The same answer from a plain shell as under the hook. Never prints a key or token. |
| `disable` / `enable` | Turn capture off/on without discarding the credential. |
| `backfill [--dry-run] [--limit=N] [--agent=claude\|codex\|cursor]` | Upload Claude Code, Codex and Cursor history that predates capture being on, in one list across the three. Newest first, in bounded batches; sub-agent transcripts are part of their lead session and are never uploaded on their own; re-run to continue. Start with `--dry-run` to see the volume first. |

**Catching up on what was missed.** Capture normally happens at `SessionEnd`. When that never
fires — a crash, a kill, or the plugin having been disabled for a while — the next session
started in the same directory flushes what was stranded there, so an ordinary gap heals on its
own. That per-workspace catch-up is deliberately capped, so it drains a session or two at a
time rather than stalling the start of your work. It goes newest first, so current work arrives
before old history, and skips a transcript written in the last 10 minutes: that session is
probably still running, and its own end (or a later start) sends it. A sub-agent's transcript (under `<session>/subagents/`, its lines marked
`isSidechain`) is part of its lead session and is never uploaded as a session of its own.

It is not a way to import a year of history. For that, `backfill` sweeps Claude Code's, Codex's
and Cursor's history on the machine and uploads everything not already current:

```bash
bonez-session-sync.mjs backfill --dry-run   # how much would this publish?
bonez-session-sync.mjs backfill             # publish the first batch
```

It is a deliberate command and no hook ever triggers it, because it publishes a large volume of
past conversation to your organization's System Model in one go. Each upload is recorded as it lands,
so interrupting it is safe and re-running continues where it stopped.

**When capture is set up but not working,** Claude Code shows you one line at the start of a
session, at most once a day per reason, for example: "Bonez session capture has not uploaded since
1 Sep (certificate check failed). Run `node ".../bonez-session-sync.mjs" status` for details." It
appears when the last three upload attempts all failed, when the last attempt failed and nothing
has uploaded for three days, or when the settings sit in an older folder
the hook no longer reads (running `status` moves them). The line is shown to you, not added to the
model's context. It is worked out from what the uploader recorded, locally: a session it skips on purpose (empty,
unchanged, out of scope) or has not reached yet (still open) never counts. This line is Claude Code's only;
`status` gives the same answer everywhere. A
failed upload also writes its cause to `sync.log`: the step (token refresh, presign, upload,
complete), the host, and the error code and message.

Kill switch: `BONEZ_SESSION_SYNC=0` disables capture without touching the installed
config — the same escape hatch `BONEZ_MCP_GATE_DISABLE` gives the write gate.

**Where the credential lives:** `~/.bonez/session-sync/` — agent-neutral, so **one `login`
covers all three clients**. It used to be `~/.claude/plugins/data/<plugin>-<marketplace>/`,
which only worked while Claude Code was the only leg: Cursor doesn't set `CLAUDE_PLUGIN_DATA`,
so it could never find a credential Claude Code had written under a marketplace named anything
but `bonez` — and a Cursor-only user got a `~/.claude/` directory for a product they don't use.
An existing install is found and moved on the next `login`/`install`/`status`; the old copy is
left in place in case an older build still reads it. `BONEZ_SESSION_SYNC_DATA` overrides the
location outright.

**Cursor leg:** nothing extra to enable — the plugin registers the `sessionEnd` hook itself
(`plugins/cursor/hooks/hooks.json`), so a `login` is the only step. Two differences worth knowing:

- Cursor's transcripts are thinner than the other two agents'. Records carry the role and the
  message content (including which tools were called) but **no timestamps, no working
  directory, and no git branch**. The workspace root is recovered from the hook payload
  (`workspace_roots`, falling back to `CURSOR_PROJECT_DIR`) — which is what makes `--repo`
  scoping work — and the conversation's timestamps stand in from the transcript file's own
  birthtime and mtime. Expect slightly coarser provenance on Cursor conversations than on
  Claude Code ones.
- **Cursor cannot run a command hook when you quit the app.** On `reason: window_close` it
  tears down its shell-exec service *before* running `sessionEnd` hooks, so every command hook
  in the batch dies with `MainThreadShellExec not initialized` — ours and any third-party one
  beside it (verified in Cursor 3.18.25's own hook log). Nothing plugin-side can fix that, so
  the Cursor leg also registers a **`sessionStart`** hook that flushes the previous
  conversations from disk on the next start. That is the path that actually carries most
  captures, and it covers crashes and SIGKILL for free. It flushes **every** stale conversation
  in the workspace (up to 20 per start), not just the last one — close a window with five chats
  open and all five sessionEnd hooks die together, so a one-per-start rule would never drain.
  A conversation counts as stale when it has never been uploaded *or* has been written to since
  its last upload, so a chat that keeps growing is re-captured rather than blacklisted. It
  never uploads the session just beginning.

  The **primary** trigger, though, is Cursor's `stop` hook: it fires after every agent turn,
  while the window is alive, independently per conversation — so three chats open at once each
  capture themselves instead of queueing behind one catch-up slot, and quitting the app loses
  nothing because the work is already uploaded. Uploading after every turn would be wasteful,
  so the uploader debounces (`BONEZ_SESSION_SYNC_DEBOUNCE_MS`, default 120s) and skips
  unchanged transcripts; a burst of quick turns collapses into one upload. `sessionEnd` and
  `sessionStart` remain as the safety net for whatever `stop` misses.
- `sessionEnd` is an IDE-lifetime event. Cursor's docs are explicit that "Cloud agents have no
  editor-lifetime session boundary. `sessionEnd` is tied to the IDE session, not a cloud agent
  chat" — so background/cloud agent conversations are **not** captured by this leg.
- Capture depends on Cursor writing transcripts at all. `transcript_path` is documented as
  nullable ("null if transcripts disabled"); when it is absent the uploader falls back to
  `CURSOR_TRANSCRIPT_PATH` and then to a walk of `~/.cursor/projects/*/agent-transcripts/`, but
  if Cursor has written nothing there is nothing to capture and the hook is a silent no-op.

**Live sessions (Claude Code, Codex and Cursor).** While capture is on, and only for a session whose
repository is inside your capture scope, the plugin also tells Bonez that the session is running,
so teammates can see "working here now, edited `src/x.py`". It sends:

- when the session starts: the session's id, the repository's name as `owner/name` (from the Git
  origin), and which tool it is (`claude-code`, `codex` or `cursor`). A Codex session's id is its
  rollout file's name (`rollout-<time>-<id>`), the id its transcript upload is filed under;
- after a Read, Edit or Write (in Codex, an `apply_patch`: each file on its `*** Add File:` and
  `*** Update File:` lines): whether the file was read or changed, its path **inside the
  repository** (`owner/name/src/x.py`), and the time.

Nothing else: no file content, no prompt, no command line, no title, no path on your laptop. A
file outside the repository sends nothing. Teammates see the files you changed; a file you only
read just keeps the session marked as working and is never shown. There is no end message: the
session leaves teammates' lists when its transcript upload is imported, or after 30 quiet
minutes. Capture off (`disable`, `logout`, `BONEZ_SESSION_SYNC=0`) or a repository out of scope
sends nothing at all. The hooks only write a line to a local file; a background process sends it,
and a failure is one line in `sync.log`. A Bonez server without this feature refuses the first
call, and the plugin stops trying for that session. Once a session is announced, the recall hints
the plugin gives the model name the session's id and ask it to pass it as `session` to
`memory_recall`, so the session's own reads and edits are not shown back to it as someone else's
work; before that, or when the server refused, the hints are unchanged. A session's local
bookkeeping (under `presence/` beside the credential) is removed at its end, and anything older
than three days is swept at the next start.

**Codex leg:** the plugin bundles SessionStart, PostToolUse and SessionEnd hooks. Codex skips a plugin's hooks until you trust them: open `/hooks` (CLI) or **Review hooks** (app) and approve Bonez after installing, and again after **every** update. Codex records the approval against the hook definitions and a hash of every file in the plugin folder (`codex-rs/hooks/src/engine/plugin_fingerprint.rs`), so any new version, even one whose hooks did not change, turns capture and the seed off until you approve again; Codex warns about it at startup, and Bonez's session-start lines in Codex repeat it. Remove any manually copied Bonez capture entries from older installs to avoid duplicate triggers. Upload still requires capture to be on (the offer's link, `on`, or `login`).

### Native System Model context and live entity updates

In the full plugin, Claude Code, Codex and OpenCode call `memory_recall` on prompts and file touches. Cursor can inject context at `sessionStart` and after a file tool, but cannot add it in `beforeSubmitPrompt`; its initial seed names the repo rather than a prompt. A hook supplies the host session label, the repo and up to 4,000 characters of the task on a prompt, or repo-qualified paths on a file touch. The gateway binds those entities and returns both relevant context and any pending `<bonez_entity_update>`. The plugin caps the combined context at 8,500 UTF-8 bytes. OpenCode keeps the brief as a session instruction and delivers updates once. These reads are independent of transcript capture.

**Connection.** OpenCode can use the connected `bonez` MCP server’s OAuth token when its audience matches the endpoint. Standalone commands (including the background listener) do not have access to a host's private MCP login. Supply a read-scoped `BONEZ_API_KEY` or `BONEZ_TOKEN` in the harness environment, or set `BONEZ_SYSTEM_MODEL=1` to use an existing, unexpired `bonez:read` plugin CLI sign-in for that gateway. Use the same Bonez account as the host. The helper does not start a sign-in or use a capture credential. Set `BONEZ_URL` to your gateway, or use the existing `bonez_url` plugin option, gateway/MCP environment settings, or installer-selected server. Conflicting explicit addresses disable the hook.

For an environment bearer on a self-hosted server, also set `BONEZ_URL` (or `BONEZ_GATEWAY_URL` / `BONEZ_MCP_URL`) to its intended destination. A plugin option alone cannot redirect a global credential. Set `BONEZ_SYSTEM_MODEL=0` to disable these automatic reads. The host’s normal MCP tools still work without a separate hook credential. In that case the full plugin retains its local recall guidance and Codex’s host-authenticated start-of-session seed. The hook-free directory packages provide remote tools only.

For an explicit background wait, run `node <plugin root>/bin/bonez-channel-listen.mjs <channel_id> --since-seq <last_seen_seq> --timeout 60` in the background. `channel_create` supplies both starting values. Re-arm from `next_since_seq` on a delivery or timeout. No output means there is no confirmed cursor to advance.

Claude's Read/Edit/Write hook, and Codex's `apply_patch` hook, resolve a repository file locally and supply its System Model ref so the model can recall relevant records. The guidance asks for `message` (the current task in one sentence) next to `refs`, so file recall can match what the team learned to the task; on a server that does not take `message` with `refs`, the agent sends the refs alone. Scratch files outside a repository produce no recall hint. File-tool guidance and the session-context skill direct the agent to look up a repo-qualified file, ticket or PR, fetch the relevant WorkItem and inspect its evidence. Agents using shell tools follow the same skill. Only a memory used in an answer should be reported through `memory_cite`. A server released before the memory tools has no `memory_recall` or `memory_cite`; there, the agent finds the record with that server's search and fetch tools, and the fetched record carries its attached memories. Signing a coding tool in to Bonez does not turn on session capture: capture needs its own consent.

## Sharing sessions once, without the plugin

A teammate who should not install anything can still share their recent sessions: the team's admin shares a link
from their Bonez server, and the teammate runs the one command it shows (`curl -fsSL <server>/contribute/<token>/run
| sh`, or `irm …/run.ps1 | iex` on Windows). It runs `bonez-contribute` once: it finds the Claude Code, Codex and
Cursor sessions from the last 30 days that ran in the team's repositories (the one you just finished included), removes secrets on the computer with the
same readers and redaction as session capture, asks "Send them? [Y/n]", uploads them to that server only, and exits.
No account, nothing installed, no settings written. Sessions from other folders stay on the computer. Details,
options and how a release of the programs is cut: [contribute/README.md](contribute/README.md).

## Publishing a plugin

Publish a built plugin folder (`package.json` and `dist/` only) with `bin/bonez-plugin-push.mjs`. Only an org admin of your Bonez server can.

**The first time you sign in, in the browser; there is no key to mint.** `BONEZ_URL` (or `--server`) is your server's address, nothing else is set:

```bash
node bin/bonez-plugin-push.mjs --server https://bonez.example.com ./my-plugin/out/my-plugin
# sign in at: https://<your sign-in service>/activate?user_code=ABCD-EFGH
# code: ABCD-EFGH                              (exit 4: a browser tab was opened too; approve there)
node bin/bonez-plugin-push.mjs --server https://bonez.example.com ./my-plugin/out/my-plugin
# pushed @acme/pi-my-plugin 1.0.0 ... rolling out to 3 computers   (the second run finishes the sign-in and publishes)
node bin/bonez-plugin-push.mjs --server https://bonez.example.com ./my-plugin/out/my-plugin   # from now on: no prompt
```

Two runs, because a coding agent's shell shows a command's output only when the command ends: the first run starts the sign-in, prints the address and the code and **exits 4 at once**, so the creator can tell you to approve; the next run (any of `--login`, a publish) waits up to 5 minutes for the approval, saves the tokens and carries on. `--login` does just the sign-in, `--logout` forgets it. If you deny the sign-in or the code runs out, the run says so in one line (exit 4) and the next one starts over.

**Credentials, in this order.**

1. `BONEZ_API_KEY`: a key with the **plugins** scope that an org admin mints in the console, for CI and machines without a browser. The folder is POSTed to `$BONEZ_URL/api/admin/org/plugins` with it, as before. A wrong key is the server's refusal; it never falls back to signing in.
2. A saved sign-in for that server.
3. Otherwise it signs you in, as above.

```bash
export BONEZ_URL=https://bonez.example.com   # your server (the /mcp address works too)
export BONEZ_API_KEY=bnz_...                 # CI only: scope "plugins", minted by an org admin
node bin/bonez-plugin-push.mjs ./my-plugin/out/my-plugin
node bin/bonez-plugin-push.mjs --status @acme/pi-my-plugin   # with a key only, for now: is it on the server, and does each computer have it?
```

On Windows PowerShell:

```powershell
node "$env:USERPROFILE\.claude\plugins\cache\bonez\bonez\<version>\bin\bonez-plugin-push.mjs" --server https://bonez.example.com .\my-plugin\out\my-plugin
```

**What it does when signed in.** It discovers your server's sign-in service from `<server>/.well-known/oauth-protected-resource/mcp` (then the authorization server's `/.well-known/oauth-authorization-server`, else `openid-configuration`) and starts an OAuth device flow (RFC 8628) as the Bonez CLI application your server names in its `/auth/config`, else the shipped one (client `qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm`), or `BONEZ_CLIENT_ID` (see [Which sign-in client](#which-sign-in-client)) for the scopes `bonez:read bonez:write offline_access` and the audience your server names. With the access token it calls your server's MCP endpoint (`<server>/mcp`: `initialize`, then the `vendor_write` tool with the operation `bonez.plugin.publish.v1` and the same `{files, sha256}` the upload route takes), so the checks are the route's own. The access token is refreshed with the refresh token before it runs out and once more if the server answers 401; when the refresh is refused it signs you in again, and so it does when the server says the token's scope is too small.

**Where the sign-in is saved.** `~/.bonez/plugin-login.json` (`os.homedir()`: on macOS and Linux `$HOME`, on Windows `%USERPROFILE%\.bonez\plugin-login.json`), one entry per server origin: the access token, the refresh token, when it runs out, the scope, and, while a sign-in waits for the browser, the pending device code. **On macOS and Linux the file is mode 0600 (and its folder 0700). On Windows Node cannot set permissions; the file is protected only by what your user profile already has, which on a normal install is you, SYSTEM and the administrators**. Nothing more is done there, so on a shared Windows machine run `--logout` when you are finished. The tool never prints a token, and refuses to send one over plain `http` (except to `localhost`, or with `BONEZ_ALLOW_HTTP=1`) or to follow a redirect with it.

**Exit codes.** `0` published (or signed in, signed out, listed), `1` refused by the server (its code and detail as sent; for an account that is not an admin: `your account is not an admin of this Bonez server`), `2` nothing sent (bad usage, folder or configuration), `3` server unreachable or answer unreadable, `4` waiting for you to approve the sign-in in the browser (or it was denied or expired).

**Where the tool is.** In a clone of this repo it is `bin\bonez-plugin-push.mjs` (and `bin\bonez-package-hash.mjs`). Installed with the plugin, it sits in the plugin's own folder under `bin/`: for Claude Code `~/.claude/plugins/cache/bonez/bonez/<version>/bin/` (on Windows `%USERPROFILE%\.claude\plugins\cache\bonez\bonez\<version>\bin\`, the path in the PowerShell line above; `<version>` is the folder named for the installed version), for Cursor `~/.cursor/plugins/cache/bonez-io-ai-plugin/bonez/<hash>/bin/` (`%USERPROFILE%\.cursor\plugins\cache\...` on Windows), for Codex the `bin/` of the installed `codex/` plugin folder (the skill finds it two folders above itself). Inside a Claude Code session with this plugin enabled, `bin/` is also on the Bash tool's `PATH`, so `bonez-plugin-push.mjs <folder>` works bare on macOS and Linux; on Windows call it as `node <path>`.
It needs only Node 18+. The tree hash is over bytes (line endings and a BOM are never normalised) and
its paths use `/` on every OS, so a folder built on Windows gets the gateway's hash.

- **The address.** `BONEZ_URL` is your server: `https://bonez.example.com`. A trailing `/mcp` (the address you gave your AI tool) and trailing slashes are dropped. A bare host works: `bonez.example.com` is tried over `https`, and `localhost:4000`, `127.0.0.1:4000` and `[::1]:4000` over `http`. When the server cannot be reached, the message names the full address it tried and says to check `BONEZ_URL`. A server with a self-signed or private-CA certificate fails the TLS check: point Node at the CA with `NODE_EXTRA_CA_CERTS` (`export NODE_EXTRA_CA_CERTS=/path/ca.pem`, or `$env:NODE_EXTRA_CA_CERTS = "C:\path\ca.pem"`); never switch the check off, the key or the sign-in would go to whoever answers.
- **The key.** Mint a key with the **plugins** scope in the console. It reaches plugin upload and
  the plugin list only, and the server checks on every request that its owner is still an org admin.
  The command never prints it, refuses to send it over plain `http` (except to `localhost`, or with
  `BONEZ_ALLOW_HTTP=1`) and does not follow redirects with it. The environment variable reaches only the window (and the programs started from it) where you set it (`$env:` in PowerShell): run the tool there.
- **What the server accepts.** Only `package.json` and files under `dist/` ending in `.js .mjs .cjs .json .map .txt .md`; at most 32 files and 8 MiB; a lowercase npm-style name and a `version`. A folder you opened in Finder or Explorer may hold a `.DS_Store`, `Thumbs.db` or `desktop.ini`: the server refuses the upload, and the hash and push tools stop first and name the file. Delete it.
- **Checking it landed.** The publish prints the plugin's name, version, fingerprint (it must equal the folder's hash) and how many computers it rolls out to. The Library page of the console lists the plugin with each computer's state, and with an API key `bonez-plugin-push.mjs --status [<package name>]` prints the active version with its fingerprint and each computer's state: `ready`, or `not_delivered` until its next heartbeat (about 30 seconds). A signed-in session cannot list plugins yet, so `--status` says it needs the key. Then choose the plugin in the agent builder's **Plugins** field (it writes the agent's `metadata.packages`, which the server hands the harness as the run plan's `execution.packages`).
- **What it does not carry.** Environment variables, apt packages and host mounts are not part of a
  publish; the creator prints them and an operator sets them once per computer.
- **Servers.** Needs a Bonez server release with plugin upload; an older server answers 404 or does not know the operation, and the
  command says so.

## Layout and development

See [CONTRIBUTING.md](../CONTRIBUTING.md): the sources, the generated `plugins/` folders, the build and the tests.
