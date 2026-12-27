# Bonez plugin

[Bonez](https://bonez.io) keeps your organization's System Model: its connected model of code, tickets, people, services, agents and what they learned. This plugin brings it into the coding agent you already use, over MCP: search, memories and rules, loops, and optional saving of your coding sessions.

Works with Claude Code, Codex, Grok Build (the desktop app, formerly Cursor, and the terminal app) and OpenCode, against Bonez's cloud or your own Bonez server. The MCP server alone works in the Claude app, ChatGPT, VS Code and any MCP client.

## Install

[![Add to Claude](https://img.shields.io/badge/Add_to-Claude-D97757?style=for-the-badge)][add-claude]
[![Add to Grok Build](https://img.shields.io/badge/Add_to-Grok_Build-000000?style=for-the-badge)][add-cursor]
[![Install in VS Code](https://img.shields.io/badge/Install_in-VS_Code-0098FF?style=for-the-badge)][add-vscode]

The Bonez MCP server is `https://gateway.bonez.io/mcp`. It signs you in with OAuth on first use; no key is needed.

| Client | Install |
| --- | --- |
| Every tool on this computer | `curl -fsSL https://gateway.bonez.io/mcp/install.sh \| sh` (Windows: `irm https://gateway.bonez.io/mcp/install.ps1 \| iex`) |
| Claude app (chat, Cowork) | [Add to Claude][add-claude], then Connect |
| Claude Code | `claude plugin install bonez --marketplace https://github.com/bonez-io/ai-plugin#stable` |
| ChatGPT | [Plugins][add-chatgpt] > **+** > **Add custom MCP server**, with the URL above and OAuth |
| Codex | `codex plugin marketplace add bonez-io/ai-plugin --ref stable && codex plugin add bonez@bonez` |
| Grok Build desktop (formerly Cursor) | [Add to Grok Build][add-cursor] (MCP server), or the full plugin below |
| Grok Build terminal | `grok plugin marketplace add bonez-io/ai-plugin --git-ref stable && grok plugin install bonez@ai-plugin --trust` |
| OpenCode 2 | `{ "plugins": ["@bonez-io/opencode"] }` in `opencode.json` |
| VS Code | [Install in VS Code][add-vscode] |
| Any MCP client | a remote (streamable HTTP) server at the URL above |

<!-- Swap add-claude and add-chatgpt to the directory listing URLs when approved. -->
[add-claude]: https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Bonez&connectorUrl=https%3A%2F%2Fgateway.bonez.io%2Fmcp
[add-chatgpt]: https://chatgpt.com/plugins
[add-cursor]: https://cursor.com/install-mcp?name=bonez&config=eyJ1cmwiOiJodHRwczovL2dhdGV3YXkuYm9uZXouaW8vbWNwIiwiaGVhZGVycyI6eyJ4LWJvbmV6LW1jcC1jb25zdW1lciI6ImN1cnNvciJ9LCJhdXRoIjp7IkNMSUVOVF9JRCI6InFGWDBienNrZGNEQmhiSmFCQndHb2lMTjV5V2tCck1tIiwic2NvcGVzIjpbImJvbmV6OnJlYWQiLCJib25lejptZW1vcnkiLCJib25lejp3cml0ZSJdfX0%3D
[add-vscode]: https://vscode.dev/redirect/mcp/install?name=bonez&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fgateway.bonez.io%2Fmcp%22%7D

The easiest way is your server's install page, for example <https://gateway.bonez.io/mcp/install>. It shows one command for your computer, installs into every tool it finds, and opens one sign-in in the browser. Session saving is offered right after.

**OpenCode 2** (`@bonez-io/opencode`): add the package to OpenCode's `plugins` in `opencode.json`:

```jsonc
{ "plugins": ["@bonez-io/opencode"] }
```

For development, add the absolute path of this checkout instead; `opencode plugin list` shows `bonez`. It adds the Bonez
MCP server, registers the skills and commands, carries team context into the session, and saves sessions (yours and a
14-day catch-up) with this computer's sign-in — see [Reference](docs/reference.md#opencode-2) for the detail.

Or install into one tool yourself:

```bash
# Claude Code (2.1.292 or later)
claude plugin install bonez --marketplace https://github.com/bonez-io/ai-plugin#stable

# Codex
codex plugin marketplace add bonez-io/ai-plugin --ref stable && codex plugin add bonez@bonez

# Grok Build terminal
grok plugin marketplace add bonez-io/ai-plugin --git-ref stable && grok plugin install bonez@ai-plugin --trust
```

Grok Build desktop (formerly Cursor): copy [`plugins/cursor`](plugins/cursor) to `~/.cursor/plugins/local/bonez` (`%USERPROFILE%\.cursor\plugins\local\bonez` on Windows) and reload the window.

Sign in once per tool: Claude Code `/mcp`, pick `bonez`, **Authenticate**; Codex `codex mcp login bonez`; Grok Build desktop **Customize > MCPs > bonez > Authenticate**; Grok Build terminal `grok mcp login bonez`.

For your own server in Claude Code, add `--config bonez_url=https://your-server` to the install command. In the Grok Build terminal app, also run `grok mcp add --transport http bonez https://your-server/mcp`.

## What you get

- **Skills** that tell the agent when Bonez helps: starting a task, remembering what you teach it, finding prior art and owners, suggesting loops for recurring work, building and testing them, reviewing code with your team's rules.
- **Commands** to recall, remember and manage loops by hand, and `setup` for sign-in and session saving.
- **Hooks** (the full plugin): recall as you work, and saving your sessions to your team's Bonez when you turn that on. Secrets are removed on your computer first.

Two builds of the same plugin exist. The **full** one (hooks, session saving, your own server) installs as above. The **directory** build is what the Anthropic, OpenAI and Grok Build directories list: the tools and skills, with no hooks.

## More

- [Reference](docs/reference.md): sign-in and credentials, session saving, the write prompt, Windows, other clients.
- [Session saving](docs/session-capture.md): what is saved, where, and how to turn it off.
- [CONTRIBUTING.md](CONTRIBUTING.md): how the repository builds its plugins, and the rules for a public repository.

Bonez: <https://bonez.io>. Privacy: <https://bonez.io/privacy>. Support: <https://bonez.io/support/>. MIT licensed.
