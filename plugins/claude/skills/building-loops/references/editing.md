# Changing a loop

1. **Read it**: `get_loop` gives the loop in the simple form and its `version`. `showing` says whether you see the live loop or a draft with unpublished changes.
2. **Change only what was asked**: `update_loop` with `name`, `expected` (that `version`) and `edits`. All edits apply or none do. The result is a draft; the live loop runs on unchanged.
3. **Fix `problems` and try it, then publish or ask first**, as for a new loop ("When to publish" in the skill). Tell the person the `changes` and any `new_rights`.

```json
{"name": "merge-request-review", "expected": "<version>", "edits": [
  {"op": "replace_text", "id": "review", "field": "task", "find": "Look for bugs.", "with": "Look for bugs and missing tests."},
  {"op": "set_step", "id": "post", "set": {"resources": {"channel": "#reviews"}}}
]}
```

| Edit | Does |
|---|---|
| `set_step` (`id`, `set`, `unset`) | changes fields of a step; `input`, `resources` and `limits` merge by key |
| `add_step` (`after`, `before` or `in`, `branch`, `step`) | adds one; `in` with `branch` puts it inside `then`, `else`, `rejected` or a case |
| `remove_step` (`id`) | removes one; what refers to it is reported |
| `rename_step` (`id`, `to`) | renames it and the references to it |
| `move_step` (`id`, `after` or `before`) | moves it |
| `replace_text` (`id`, `field`, `find`, `with`) | changes words in a long text; `find` must match exactly once |
| `set` (`set`, `unset`) | changes the top level: `on`, `title`, `limits` |

`set` replaces a top-level field as a whole, so to change one filter of `on`, send all of `on`. Send a whole `spec` only for a rewrite.

- **Someone else changed it.** A conflict means the `version` you read is old. Read again, look at what changed, apply only your edits to it. Never work around it with a new name.
- **There is a draft you did not make.** It holds someone's unfinished work, and publishing takes all of it live. Show the person before going on.
- **Only the owner or an admin** can change an organization's loop. Say who that is instead of copying the loop.

## On, off and gone

- `update_loop` with `state: "paused"` stops new runs, `"active"` resumes. Runs under way go on; `cancel_loop_run` stops one and cannot undo what it did.
- `retire_loop` takes a loop out of use, `restore_loop` brings it back switched off. `delete_loop_draft` deletes for good a draft that was never published.
- To go back: `get_loop` with an older `revision`, then `update_loop` with that `spec` on the current `version`, and publish.

Each of these is the person's decision: say what will happen and wait for a yes.
