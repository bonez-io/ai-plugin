---
name: building-loops
description: Creates, changes, tests, publishes, runs and debugs a Bonez loop, a saved job that runs on a schedule, on an event in a connected system, or by hand. Use when the person asks for one or has agreed to one, for example "create a loop", "automate this", "when a ticket is opened, post it to Slack", "add an approval step", "change the schedule", "test the loop", "publish it", or "why did last night's run fail". Covers writing the loop, fixing what the server refuses, trying it without effects, when to publish it and when to ask first, and telling the person what it can do. To offer a loop nobody asked for, use suggesting-loops.
---

# Building loops

Look at the tools you have. With `publish_loop`, follow this page. Without it the server is an older one: follow `references/older-servers.md` instead.

A loop is written in the **simple form**: what starts it (`on`) and its `steps`, top to bottom.

```json
{
  "name": "pr-review-to-slack",
  "title": "Review pull requests in Slack",
  "on": [{"event": "github.pull_request.changed", "config": {"actions": ["opened"]}, "resources": {"repository": "acme/storefront"}}],
  "steps": [
    {"id": "review", "agent": "reviewer", "input": {"pull_request": "{{trigger.pull_request.number}}"},
     "task": "Review the pull request of acme/storefront given in `pull_request`. In `summary` list the problems that matter, or say there are none.",
     "rights": ["github:pr:read"], "output": {"summary": "string"}},
    {"id": "post", "action": "slack.message.send", "resources": {"channel": "#reviews"}, "input": {"text": "{{review.summary}}"}}
  ]
}
```

## The common path

1. **Look first.** `list_loops`: when one already does the job, or nearly, change it instead (`references/editing.md`).
2. **Write it.** Start from the nearest file in `examples/`. Take operation names and their inputs from `get_loop_catalog`, agent handles from `list_agents`, and the names of repositories, channels and projects from `list_loop_resources`. Ask the person only what you cannot look up and what changes the loop, in one message.
3. **Save a draft.** `create_loop` with `spec`. A draft runs nothing.
4. **Fix everything at once.** The answer lists every problem, each with its `path`, its `fix` and the values allowed. Correct them all in one `update_loop` with `edits`. For `choices` (a name that fits several things) ask the person which one. Read `filled`, what the server decided for you. Go on when `ready` is true.
5. **Try it.** `run_loop_trial` with `wait_seconds`: reads happen, writes are held, no agent starts.
6. **Publish, or ask first.** See "When to publish" below. `publish_loop` with the `version` you read as `expected` switches the loop on.
7. **Say what it can now do.** What starts it and how often, what it reads, every place it writes to and as what, who approves, and what the trial did not show.
8. **Run it only when asked.** `run_loop` with `wait_seconds` is a real run with real effects. Read how it went with `get_loop_run`, and say what happened rather than that it started.

`next` in every answer says what to do now. When it and this page differ, follow `next`; it never stands in for the person's decision.

## When to publish

If the person asked for this to work and their request clearly calls for every right it needs, publish it without asking again, then tell them in plain words what it can now do. Ask first if it needs a right their request does not clearly call for, if they asked for a draft or to see it first, or if who, where or what it acts on was a guess: a channel, repository, project or person they did not name, or that could mean several, is a guess, however likely; the only one there is, is not. If they did not say what it should do, save a draft and ask.

The same holds for a change to a live loop, where `new_rights` lists what the live version does not have. When you ask, save the draft, show what starts it, its new rights and every place it writes to, and wait for a clear yes. Changes in the draft that someone else made were not asked for: show those too. `publish: true` on `create_loop` or `update_loop` saves and publishes in one call, and publishes nothing while a problem is left. Asking for a loop is not asking to run it: run it for real only when the person asked for that, else offer it.

## Choosing well

- **A plain action when the values are known, an agent when something must be read and judged.** Let the agent return fields and let an action after it do the write: the write is then visible, held in a trial, and can have an approval before it. To pick one of a few names, use `classify`. To test a value you have, use `if`.
- **Narrow rights.** Start an agent with none and add what its task needs, reads before writes. An agent whose result an action posts needs no right to post.
- **Filter at the start.** Name the exact actions, labels or branches on the trigger, so runs that would do nothing never begin.
- **Do not do it twice.** Events repeat, and a schedule sees the same items every time. Look only at what changed, check for the loop's own earlier comment, and keep the loop from starting itself with what it writes.
- **A task stands alone.** It is fixed words: what differs per run goes in the step's `input`. No one is there to ask: name the place, the steps, what counts, what to return, what to do when something cannot be read, and what not to touch. No secrets.

## When something is missing

If no operation, right or step does a part of the request, do not build a stand-in: no agent told to poll or wait, no operation that is only close. Say which part is not possible, offer the loop without it, and record it with `save_loop_gap` in the person's words. An unconnected system is different: an admin connects it, then the loop works.

## More, when you need it

Beside this file, in `references/`:

- `steps.md`: each kind of step, and order, outcomes and failures.
- `step-agent.md`: choosing or creating the agent of a step.
- `values.md`: references such as `{{review.summary}}`, and conditions.
- `starts-and-places.md`: triggers, manual input, and naming a repository or channel.
- `editing.md`: changing, pausing, restoring and retiring a loop.
- `testing.md`: what a trial shows, and made-up results for agent steps.
- `diagnosing.md`: a run that failed, stopped or did too little.

`examples/` holds complete loops: `schedule-digest`, `event-to-message`, `triage-with-branches`, `classify-and-route`, `approval-before-a-write`, `wait-then-act`, `for-each-item`, `loop-calls-loop`, `no-agent-loop`, `change-an-existing-loop` (all `.json`; the loop is under `spec`). Their agents, channels and repositories are made up: replace them.
