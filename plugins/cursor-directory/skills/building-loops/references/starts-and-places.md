# What starts a loop, and the places it touches

## `on`

A list: usually one item, several when several things start it.

- **A schedule**: `{"schedule": "30 8 * * 1-5", "timezone": "Europe/London"}`. Say the zone; without one it is UTC, and the time the person hears should be theirs.
- **By hand**: `{"manual": true, "input": {"tag": "string"}}`. The fields are read as `{{trigger.tag}}`.
- **An event**: `{"event": "<operation>", "config": {...}, "resources": {...}, "when": <condition>}`. Find it with `get_loop_catalog`, `section: "triggers"`, then read that one in full for its filters and fields.
- **Another loop**: `{"event": "loop.called", "input": {"issue_id": "string"}}`.

Filter in `config` first, since it is checked before anything starts, and in `when` for what `config` cannot say. Leave out a version to get the newest; the draft keeps the one it got.

Before you settle on a trigger, ask of it:

- How often does it happen? Tell the person in runs ("one per opened ticket"), never in an invented cost.
- Does the loop cause it? A loop that starts on `updated` and updates the same thing starts itself. Use the narrower action, or leave out what bots do where the trigger can.
- Can it come twice for one thing? Runs about the same object usually join or follow each other; `filled` says what the server took as the loop's subject. `limits.quiet_period_seconds` keeps a burst to one run.
- Does the event carry what the steps need? If not, read it with an action first.

One event cannot stand for "all of these are done". For that, start on one and use a `check` wait on the whole.

## `resources`

A place by the name people use: `{"repository": "acme/storefront"}`, `{"channel": "#reviews"}`, `{"team": "ENG"}`. The keys are the operation's own, given in the catalog.

- An action without `resources` uses the event's own place, where it has one. Name it when it is another.
- `list_loop_resources` finds them by `words`, for a `type`, or by `operation_type` for what one trigger or action takes. What it does not list, the loop cannot reach.
- A Slack message can go to one person instead of a channel: `{"channel": "me"}` for the person asking, or a member's email or Bonez user id. A display name is not enough: ask whose email it is.
- When a name fits several, the answer has `choices`. Do not pick for the person.
- `"*"` means all, on a trigger only. Say so to the person: it is every repository, those added later too.
- With several accounts of one system, `connection` says which.
- An agent step's own `resources` narrow what its rights reach. Give them when the task is about one place.
