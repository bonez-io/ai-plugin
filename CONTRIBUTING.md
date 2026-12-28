# Contributing

## This repository is public

Everything here is public: the files, every commit message, branch name, pull request title and body, and the
whole history. Write for an outside reader.

- **No internal references.** Leave out issue-tracker ids and links, private repository names, customer or demo
  organization names, staff names, internal hosts and environments, cloud account ids, resource names and secret
  paths, and backend-only setting names. Describe the behaviour instead: "a self-hosted Bonez server whose sign-in
  uses a different Auth0 tenant", not the name of one of ours.
- **No secrets, real or fake-looking.** Test fixtures build token-shaped strings at run time (see
  `tests/session_sync.test.mjs`). A credential that reaches a commit must be rotated: removing it from the tree, or
  even from history, does not take it back.
- **Public OAuth client ids are not secrets** and may appear (`qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm` is the public
  Bonez CLI client).

CI enforces this in `.github/workflows/public-hygiene.yml`:

- `scripts/check-public-hygiene.mjs` checks every tracked file, the pull request's title and body, and the
  messages of its commits against a deny-list. Run it locally with `node scripts/check-public-hygiene.mjs`.
- gitleaks (`.gitleaks.toml`) scans the tree and the pull request's commits for secrets.

A hit that has to stay, because removing it would change behaviour, goes in `.public-hygiene-allow`, one line per
file, with the reason. Keep that list short.

## How the plugins are built

One source tree, seven generated packages. Folders and ids named `cursor` are for the Grok Build desktop app, which was called Cursor and still uses those names; `grok` is its terminal app. Edit the sources; never edit `plugins/`.

| Source | What it is |
|---|---|
| `skills/`, `commands/` | written once, in Claude Code's dialect (`/bonez:name`, `$ARGUMENTS`); the build rewrites them for Cursor and Codex |
| `hooks/` | the Claude Code hook configuration and the write gate |
| `bin/` | the shared code: hook helpers, sign-in, session saving |
| `opencode/` | the OpenCode plugin (an npm package) |
| `assets/`, `LICENSE`, `package.json` | icons, licence, and **the one version**, stamped into every manifest |
| `scripts/plugin/` | what differs per harness: `meta.json` (name, description, links, sign-in client), `public-tools.json` (36 public tools plus four for callers with an Inbox, and which Codex asks about), `codex/` and `cursor/` hook wiring and templates, `openai/metadata.json` (the OpenAI listing and review cases) |

`node scripts/build-plugins.mjs` writes:

| Folder | For | Holds |
|---|---|---|
| `plugins/claude` | Claude Code | skills, commands, hooks, `bin/`, a server URL option |
| `plugins/grok` | the Grok Build terminal app | the same as `plugins/claude` with a fixed server URL, because Grok does not fill in Claude Code's option |
| `plugins/claude-directory` | Anthropic's directory | skills, commands, fixed https URL; no hooks, no `bin/`; Markdown, text, JSON, YAML and images only; `LICENSE.md` |
| `plugins/codex` | Codex | the compatibility layout only, as 0.14.1 shipped: `.codex-plugin/plugin.json` naming `skills` and `mcpServers: ./.mcp.json`, plus `.mcp.json`, hooks (found by default discovery), prompts, `bin/`. No root `plugin.json` or `mcp.json`: a root `plugin.json` with an OpenAI overlay makes Codex ignore `.codex-plugin/plugin.json` and take MCP servers from a root `mcp.json` in the portable format instead, which needs `authorizationUrl`/`tokenUrl` on the OAuth client — this plugin's did not have them, so no server registered at all (0.15.1's bug, fixed in 0.15.2) |
| `plugins/openai-directory` | OpenAI's directory | skills, `plugin.json` with the listing and review cases, OAuth `mcp.json` (with `authorizationUrl`/`tokenUrl`, which that portable format requires); zip it as `bonez/` |
| `plugins/cursor` | the Grok Build desktop app | skills, commands (`bonez-<name>`), the rule, hooks, `bin/` |
| `plugins/cursor-directory` | the Grok Build and Grok Bot marketplace | skills, commands; no hooks |

The four marketplaces (`.claude-plugin/`, `.grok-plugin/`, `.agents/plugins/`, `.cursor-plugin/`) keep the name `bonez` and point at `plugins/claude`, `plugins/grok`, `plugins/codex` and `plugins/cursor`; they are generated too, and so is the version in `server.json`.

To change anything shipped: edit the source, run `node scripts/build-plugins.mjs`, commit the source **and** `plugins/`. CI rebuilds and fails on any difference (`node scripts/build-plugins.mjs --check` does the same locally).

A directory package fails the build if it holds a file the directory refuses (see Anthropic's refusal of 7 December: files named like `CLAUDE.md`, `CLAUDE.local.md` or `AGENTS.md`, or sharing such a name, and any type other than Markdown, text, JSON, YAML and images), if a skill or command names something only the full build has (hooks, the gate, a local tool), or if a skill needs a file type the directory refuses. `scripts/check-directory-files.mjs` checks the committed folders; the rules are in `scripts/lib/directory-rules.mjs`.

**Mirrors.** `.github/workflows/mirror.yml` pushes `plugins/claude`, `plugins/codex` and `plugins/cursor` to `bonez-io/<name>-plugin` on a release. It is switched off (`if: false`) until those repositories exist. Nobody edits a mirror.

## Releasing

Open a pull request that raises `version` in `package.json`, with the build run and committed. When the skills or the OpenAI listing changed, also rewrite `publication.release_notes` in `scripts/plugin/openai/metadata.json`. Merging it is the release: `.github/workflows/release.yml` checks that the server has every tool the plugin names, then tags, publishes and moves `stable`, and installs the result with each real client.

| Where | How the new version arrives |
|---|---|
| Claude Code, Codex, Grok Build terminal (our marketplace) | they follow `stable` |
| Grok Build desktop, formerly Cursor | the install command copies `stable`; run it again to update |
| OpenCode | npm, published by the release |
| Anthropic's directory | reads `plugins/claude-directory` on `stable` by itself, about every six hours, and publishes a version that passes its checks. Its `.mcp.json` is frozen: a version that changes the server entry is refused. Its skills and commands hold no code blocks or web addresses, which would get every text change refused; the build turns JSON blocks into inline code and fails on the rest |
| OpenAI's directory (ChatGPT and Codex) | by hand: its portal has no upload API. The release attaches the package and opens an issue when it changed. Tool changes on the server need no upload; OpenAI scans it daily |
| xAI's marketplaces | once listed: the terminal one picks up a raised version in its daily update, the desktop and Grok Bot one reviews each update |

If a step fails, fix the cause and run the failed jobs again, or start `release` by hand. To roll back, run `promote` with an older version. `scripts/verify-install.sh <version>` shows what each client gets right now.

## Development

```bash
node scripts/build-plugins.mjs          # regenerate plugins/, the marketplaces and server.json
scripts/verify-install.sh --local       # install this checkout with the claude, codex and grok CLIs you have, in a temporary HOME
node scripts/build-plugins.mjs --check  # fail on any difference from what is committed
claude --plugin-dir plugins/claude      # load the full plugin for one session
claude plugin validate . --strict       # the marketplace
claude plugin validate plugins/claude --strict
claude plugin validate plugins/claude-directory --strict --profile directory

./tests/test_plugins.sh        # the generated plugins: versions, file sets, marketplaces, directory rules
./tests/test_skills.sh         # skills and commands: tool names, descriptions, directory-safe wording, the example loops
node scripts/check-loop-examples.mjs # every loop the building-loops skill shows is well formed
node scripts/loop-schema.mjs --check < schema.json # the bundled schema of a loop is still the server's (--write takes the new one over)
./tests/test_legs.sh           # the hooks of the full builds, run from the generated folders
./tests/test_gate.sh           # the write gate
./tests/test_session_sync.sh   # session saving (stub gateway, no network)
./tests/test_contribute.sh     # the one-time contribute uploader
./tests/test_credential.sh     # the computer credential: store, refresh, scopes, one sign-in for two tools, client counts
./tests/test_org_scope.sh      # another organization's repository: not saved, no recall
./tests/test_package_hash.sh   # plugin tree-hash tests
./tests/test_plugin_push.sh    # plugin push tests (local fake server)
./tests/test_recall_args.sh    # what the recall hook asks for
./tests/test_codex_approval.sh # Codex asks before every write tool
./tests/test_client_id.sh      # the sign-in client every static config names
./tests/test_public_hygiene.sh # the public-repository check
./tests/test_windows.sh        # hash vectors, Windows paths, LF checkout, hook commands
node --test tests/opencode_plugin.test.mjs tests/opencode_package.test.mjs tests/grok_reader.test.mjs
node --test tests/opencode_delegation.test.mjs tests/opencode_replay.test.mjs tests/capture_health.test.mjs # delegated capture, replay, capture health
./tests/with-isolated-env.sh <any of the above> # temporary HOME, file-only credential store, fake OS helpers; fails if one is called
node scripts/check-opencode-package.mjs # @bonez-io/opencode packs only the intended files
```

On Windows run the `.sh` files from Git Bash, or the Node ones directly with `node --test`. CI (`.github/workflows/check.yml`) runs the build check, the directory-file check, `claude plugin validate --strict` on the marketplace and both Claude packages, the OpenAI validator over a zip of `plugins/openai-directory`, all the tests above, and a Windows job. `.github/workflows/computer-credential.yml` runs `test_credential.sh` and the recall/native-context tests again whenever `bin/`, `hooks/` or `tests/` change.

## Publishing @bonez-io/opencode

The OpenCode 2 plugin is the npm package `@bonez-io/opencode`, built from `opencode/`, `bin/`, `skills/` and `commands/`
of this repository. `.github/workflows/npm-publish.yml` publishes it on a release tag `v<version>`, started by `release.yml`, where
`<version>` is the one `version` in the root `package.json`. The tag must name it, and CI checks with
`npm pack --dry-run` (`scripts/check-opencode-package.mjs`) that the package holds only the intended files.

The workflow does nothing until a person sets it up once:

1. **The npm organization** is `bonez-io` on npmjs.com (the package is scoped, `@bonez-io/opencode`); add the people
   who may publish.
2. **Create an npm access token** that can publish to that organization (a granular token with publish rights for
   the `@bonez-io` scope; a new package has no page to limit it to yet) and store it as the repository secret `NPM_TOKEN`
   (Settings, Secrets and variables, Actions, Secrets). It is only for the first publish; see below.
3. **Turn the workflow on** by creating the repository variable `NPM_PUBLISH` with the value `true`
   (Settings, Secrets and variables, Actions, Variables). Delete it, or set it to anything else, to turn it off again.

The workflow publishes with `npm publish --provenance --access public` and `id-token: write`, so the package page on
npm shows the commit and the workflow run it came from. A version that is already on npm is skipped, so a tag can be
re-pushed safely. See [Releasing](#releasing).

### After the first publish: trusted publishing, no token

Once `@bonez-io/opencode` exists on npm, stop using a long-lived token:

1. On npmjs.com open the package, Settings, **Trusted Publisher**, choose GitHub Actions, and enter the organization
   `bonez-io`, the repository `ai-plugin` and the workflow filename `npm-publish.yml`.
2. Release the next version. The workflow already has `id-token: write`, so npm accepts the run's identity and
   publishes without a token (provenance stays on). It installs a current npm first, because trusted publishing needs
   npm 11.5.1 or later.
3. Delete the repository secret `NPM_TOKEN`, and revoke the token on npmjs.com.
