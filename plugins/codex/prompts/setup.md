---
description: Sign this computer in to Bonez and turn session saving on or off
argument-hint: "status | login | enable | disable"
---

# /prompts:setup

Set up Bonez on this computer. The user asked for: **$ARGUMENTS** (no argument means `status`).

Run the plugin's helper with the Bash tool. It is on the Bash tool's `PATH` while this plugin is enabled, so the bare name works: `bonez-session-sync.mjs <subcommand>`. If the shell cannot find it, use `node "<plugin folder>/bin/bonez-session-sync.mjs" <subcommand>`. Show its output in full and do not shorten links.

## status

Run `bonez-session-sync.mjs status`. Say whether this computer is signed in, to which organization, and whether session saving is on. Point out `last upload attempt` and `last successful upload` when present.

## login

Run `bonez-session-sync.mjs login`. It prints a link and returns. Ask the person to open it and approve. The sign-in is saved on this computer and used by every tool that reads Bonez here. Then run `status` to confirm. One organization is signed in per computer.

## enable

Run `bonez-session-sync.mjs enable`. Session saving sends this computer's coding sessions to the team's Bonez when they end, with secrets removed on this machine first. If the computer is not signed in, run `login` first.

## disable

Run `bonez-session-sync.mjs disable`. Session saving stops. Recall keeps working. `enable` turns it back on.

If a command fails, show the exact output and stop. Never ask for, print or store a token or key.

`<plugin folder>` is the installed Bonez plugin under `~/.codex/plugins/cache/bonez/bonez/` (`%USERPROFILE%\.codex\plugins\cache\bonez\bonez\` on Windows). If there are several versions, use the newest.
