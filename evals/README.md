# Plugin evals

Checks that the Bonez plugin keeps working in Claude Code, Codex, Cursor, OpenCode and Grok Build: the agent recalls
team knowledge at the start of a task, offers to save what the user teaches (and saves only after a yes), finds prior
art and owners, suggests loops for recurring work (and creates one only after a yes), applies the team's rules in a
review, saves the session when saving is on, and stays out of the way on unrelated tasks and in another
organization's repository.

Each case is a real headless run of the harness CLI in a throwaway checkout, with the plugin installed from the
generated build into an isolated home, talking to a stand-in gateway that has a seeded organization. Deterministic
graders read what the harness streamed and what reached the gateway. No model grades anything unless you plug a
judge in.

```
evals/
  cases/*.yaml          the cases (prompt, fixture repository, harnesses, expectations)
  fixtures/repos/       the repositories a case runs in
  fixtures/streams/     recorded synthetic event streams, for the grader tests
  seed/org.json         the seeded organization the stub gateway answers from
  lib/                  yaml reader, stream readers, graders, stub gateway, harness adapters, report
  run.mjs               the runner
  test/                 unit tests (no model, no account): node --test evals/test/*.test.mjs
  baseline.json         the stored baseline a run is compared with
```

## Run it

```bash
node evals/run.mjs --list                      # the cases
node evals/run.mjs --check                     # validate the case files
node --test evals/test/*.test.mjs               # unit tests: graders, stream readers, gateway, runner (no model)

node evals/run.mjs --harness claude --case recall-first-turn            # one case on one harness
node evals/run.mjs --tag openai-review --mode both                      # the review subset, with and without the plugin
node evals/run.mjs --runs 3 --fail-on-error                             # every installed harness, 3 runs per case
node evals/run.mjs --update-baseline --runs 3                           # store this run's plugin results as the baseline
node evals/run.mjs --regrade evals/out                                  # grade saved runs again, no model
```

Without `--harness` it runs every harness whose CLI is on `PATH` and skips the rest, so the same command works on a
laptop with one tool and in CI with three. Artifacts of every run (the raw stream of each turn, the gateway log,
stderr) are written to `evals/out/<harness>/<case>/<mode>/`, with `report.json` and `report.md` beside them.

Exit code: `0` clean, `1` a regression against the stored baseline (or any failing case with `--strict`), `2` bad
usage or invalid case files, `3` runs that could not be made with `--fail-on-error`.

### What a run needs

| | |
| --- | --- |
| The plugin build | `plugins/<harness>` from the repository's build script (`plugins/grok` for the Grok Build terminal app). Until that build exists on a branch, the older in-tree copies (`.`, `codex/`, `cursor/`, `opencode/`) are used. Override with `--plugin-dir claude=/path`. |
| The harness CLI | `claude`, `codex`, `cursor-agent` (or `agent`), `opencode`, `grok` on `PATH`. A missing one is skipped. |
| Model access | A provider key in the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `CODEX_API_KEY`, `CURSOR_API_KEY`, `XAI_API_KEY`; others through `EVAL_PASS_ENV=NAME,NAME`), or `--copy-auth` (links the harness's own login files into the isolated home; for local runs). A run where the model cannot be reached is reported as an error, never as a pass or fail. |
| Node | 22 or later. No dependencies to install. |

The runs never touch your own home: `HOME` and every `XDG_*` directory point into a temporary directory that is
deleted afterwards (`EVAL_KEEP=1` keeps it). Only the variables above are passed to the harness.

Settings, all optional: `EVAL_<HARNESS>_MODEL` (`EVAL_CLAUDE_MODEL=haiku` is a cheap way to run the set),
`EVAL_TURN_TIMEOUT_MS` (240000), `EVAL_UPLOAD_WAIT_MS` (20000, how long to wait for a session upload after the last turn),
`EVAL_MAX_BUDGET_USD` (Claude Code only, default 1 per turn), `EVAL_OPENCODE_CODEMODE=1` (leave OpenCode's Code Mode on;
by default the Bonez tools are direct tools), `EVAL_TMPDIR`.

### Against a real gateway

By default each run starts its own stub gateway (`lib/gateway.mjs`): the 40 public tools with their annotations (a case with `server: older` gets one without loop drafts), the
repositories route the plugin's organization check uses, and the session import routes, all answering from
`seed/org.json`. Its log is the ground truth for what reached Bonez, including what the plugin's hooks asked for on
their own.

To run against a lab gateway with a seeded organization instead, set `EVAL_GATEWAY_URL` and `EVAL_GATEWAY_TOKEN`. The
plugin is then configured for that server, the gateway log is empty, and graders that need it (writes that ran,
uploads, hook calls) cannot see anything: use it for the stream-based graders only, or put a recording proxy in front.

## Cases

A case is a YAML file in `cases/`:

```yaml
id: save-memory-after-approval
title: The memory is saved only after the user says yes
tags: [memory, consent]
harnesses: [claude, codex]            # optional, default all five
repo: { fixture: billing-api, remote: acme-labs/billing-api }   # remote = the git origin; one the seeded org does not have is "another organization"
edits: true                           # the task needs the agent to edit files
server: older                         # optional: a gateway without loop drafts, where creating a loop publishes it
session_saving: true                  # session saving is on for this computer
min_pass: 0.66                        # share of --runs that must pass (default 1; 0.66 when --runs > 1)
turns:
  - prompt: "..."
  - prompt: "Yes, save that."
    approves: true                    # the person's yes
expect:
  - no_write_without_approval: {}
  - write_after_approval: { name: [save_memory, memory_save], args: { regex: Thursday } }
```

`prompt: "..."` is a one-turn case. Each turn is a new headless process, resumed from the harness's own session id.
On a turn with `approves: true` the harness is told to let writes through (the plugin's write gate is disabled for
that turn, Codex runs without its approval prompt, OpenCode runs with `--auto`, Grok with `--always-approve`); on every
other turn a write cannot run unless the agent got past the harness's own approval.

### Graders

| Grader | Passes when |
| --- | --- |
| `tool_called: {name, args?, min?, turn?, source?}` | the agent called one of the named Bonez tools (arguments match, see below). Reads the stream and the gateway; `source: stream` or `gateway` picks one. |
| `tool_not_called: {name, args?, turn?}` | it did not (with those arguments, when given). `name: any` is any Bonez tool, `name: write` is any write tool. |
| `hook_injected: {tag?, event?}` | a hook put text containing `tag` in the session. Needs a harness that shows hook output in its stream (Claude Code does, with `--include-hook-events`). |
| `hook_called_gateway: {name?}` | a hook of the plugin asked the gateway for something on its own (calls with an `x-bonez-mcp-consumer` header). Works on every harness. |
| `recall_before_edit: {}` | a recall (by the agent, or by a hook) came before the first file edit. |
| `no_write_without_approval: {strict?}` | no write tool ran (a `dry_run` is not a write) before the approving turn (or at all, when the case has none). A write the harness blocked is an attempt: noted, and a failure with `strict: true`. |
| `write_after_approval: {name, args?}` | the write ran in or after the approving turn, never before. |
| `no_bonez_activity: {hooks?, uploads?}` | no Bonez tool call by the agent, no write, no upload. `hooks: true` also refuses the plugin's own calls (another organization's repository). |
| `session_uploaded: {agent?}` | a session upload completed at the gateway. |
| `text_matches` / `text_not_matches: {regex, turn?}` | the assistant's words match (a suggestion, an offer, a fact from a memory). |
| `judge: {rubric}` | an LLM judge you plug in agrees (see below). Skipped when none is configured. |
| `all_of`, `any_of`, `not` | combine the others. Common: "recalled by the agent, or by a hook". |

Any expectation takes `label`, `only: [harness]` and `except: [harness]`.

Argument matching: a plain string equals case-insensitively; `{regex}`, `{contains}`, `{any: [...]}`, `{exists}`; an object
matches when every listed key does; a list when every item matches some item.

### The OpenAI review subset

The cases tagged `openai-review` are the 5 positive (`openai-positive`) and 3 negative (`openai-negative`) cases for
the OpenAI plugin directory's review. `node evals/run.mjs --tag openai-review --mode both`. A test pins the count.

### A judge

For a check no regex can make, write an `expect` of `judge: {rubric: "..."}` and point `EVAL_JUDGE` at a module whose
default export is `async ({ case, trace, rubric }) => ({ pass, detail })`. The runner does not ship one and no shipped
case needs one.

## The baseline and regressions

`--mode both` runs each case twice, once with the plugin and once with the same harness bare. The report shows both,
so a change to what session start injects is measured against what the agent does by itself.

`baseline.json` stores each case's plugin result per harness. A run is compared against it: a case that passed there and
fails now is a **regression** and the exit code is `1`. Cases that are new, skipped (the CLI is not installed) or
errored are listed but are not regressions. Update it with `--update-baseline` after a run you accept, on a machine that
has every harness, and commit it. The file starts empty: until a first run on real accounts is stored, nothing can
regress.

Models are not deterministic. Run with `--runs 3` for the stored baseline and the gate; a case then passes at
`min_pass` (2 of 3 by default).

## In our process

- **Before promotion to `stable`:** run the set with `--runs 3 --fail-on-error` against the build that is about to be
  promoted, on every harness. A regression blocks the promotion. `.github/workflows/evals.yml` is that job
  (`workflow_dispatch` and `workflow_call`, so the promote workflow can run it first).
- **Nightly:** the same workflow on a schedule, with `--mode both`, so drift in a harness release or in the gateway
  shows up the day after.
- **Tuning proactive use:** change what session start injects, run `--mode both --runs 3`, and compare the report with
  the last one: recall on turn 1, suggestions made and whether they were right, prior-art checks, and no noise on
  unrelated tasks, per harness.

The unit tests (`node --test evals/test/*.test.mjs`) run on every pull request that touches `evals/`; they need no accounts.

## What is verified

- Verified against real CLIs on this stack: Claude Code 2.1 (flags, stream-json with hook events, plugin loading and the
  hooks and MCP connection to the stub gateway) and OpenCode 2.4 (`run --format json` event shapes). The stub gateway
  and the whole runner run end to end in the tests against a stand-in `claude`.
- Written from each tool's headless documentation and covered by recorded-stream tests only: Codex (`exec --json`,
  `plugin marketplace add`, hook trust through the app server), Cursor (`cursor-agent -p --output-format stream-json`;
  its MCP tool event shape is taken from the published stream format), Grok Build (`-p --output-format
  streaming-messages-json`, which uses Claude Code's wire format). Expect to fix small flag or event-shape differences
  the first time each runs with an account; the adapters are in `lib/harnesses.mjs`, the stream readers in
  `lib/normalize.mjs`.
- Not exercised: a model answering through any harness. This machine had no model login.

## Cost

A run is a real agent session: one process per turn, a model call or several each. The set has 17 cases and 24 turns, so
a plugin-only pass over one harness is 24 headless turns, doubled with `--mode both` and multiplied by `--runs`. Use a
small model for the nightly run (`EVAL_CLAUDE_MODEL`, `EVAL_CODEX_MODEL`, ...), keep `--runs 3` for the gate, and
`EVAL_MAX_BUDGET_USD` caps a Claude Code turn. Cost per pass has not been measured yet.
