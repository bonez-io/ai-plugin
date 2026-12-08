# Bonez plugin

[Bonez](https://bonez.io) keeps your organization's System Model: its connected model of code, tickets, people, services, agents and what they learned. This plugin brings it into the coding agent you already use, over MCP: search, memories and rules, loops, and optional saving of your coding sessions.

Works with Claude Code (and Grok Build, which reads Claude Code plugins), Codex, Cursor and OpenCode, against Bonez's cloud or your own Bonez server.

## Install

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
```

Cursor: copy [`plugins/cursor`](plugins/cursor) to `~/.cursor/plugins/local/bonez` (`%USERPROFILE%\.cursor\plugins\local\bonez` on Windows) and reload the window.

Sign in once per tool: Claude Code `/mcp`, pick `bonez`, **Authenticate**; Codex `codex mcp login bonez`; Cursor **Customize > MCPs > bonez > Authenticate**.

For your own server in Claude Code, add `--config bonez_url=https://your-server` to the install command.

## What you get

- **Skills** that tell the agent when Bonez helps: starting a task, remembering what you teach it, finding prior art and owners, suggesting loops for recurring work, reviewing code with your team's rules.
- **Commands** to recall, remember and manage loops by hand, and `setup` for sign-in and session saving.
- **Hooks** (the full plugin): recall as you work, and saving your sessions to your team's Bonez when you turn that on. Secrets are removed on your computer first.

Two builds of the same plugin exist. The **full** one (hooks, session saving, your own server) installs as above. The **directory** build is what the Anthropic, OpenAI and Cursor directories list: the tools and skills, with no hooks.

## More

- [Reference](docs/reference.md): sign-in and credentials, session saving, the write prompt, Windows, other clients.
- [Session saving](docs/session-capture.md): what is saved, where, and how to turn it off.
- [CONTRIBUTING.md](CONTRIBUTING.md): how the repository builds its plugins, and the rules for a public repository.

Bonez: <https://bonez.io>. Privacy: <https://bonez.io/privacy>. Support: <https://bonez.io/support/>. MIT licensed.
