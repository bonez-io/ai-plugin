# Steps

Each step has exactly one key that says its kind. `id` is optional, and needed when another step refers to it. For the current fields of a kind and a working example, read `get_loop_catalog` with `section: "steps"`; for one operation's inputs and result, read it with `operation_type`.

| Kind | Shape | Use it for |
|---|---|---|
| `agent` | `agent` (a handle), `task`, `rights`, `output`, `input` | reading and judging |
| `action` | `action` (an operation), `resources`, `input`, `config` | one exact read or write, no model |
| `if` | `if` (a condition), `then`, `else` | one question about values you have |
| `switch` | a list of `{when, steps}`, `else` | several cases, the first that holds wins |
| `classify` | a question, `labels` (name to criteria), `input`, `uncertain_below_percent`, `cases` | a model picks one name |
| `approve` | the message, `ask` (people), `timeout`, `on_timeout`, `rejected` | a person decides |
| `wait` | a duration, or `{event, ...}`, or `{check, until, ...}` | time, an event, or a state |
| `for_each` | a reference to a list, `steps`, `concurrency` | the same steps per item |
| `run_loop` | a loop's name, `input`, `timeout` | a part several loops share |
| `kind` | any step of the full form, as it is | what the simple form cannot say |

**agent.** `task` is this job; how the agent behaves belongs to the agent. `output` names the fields later steps use, as a type name (`"boolean"`) or a JSON schema (`{"type": "string", "enum": ["low", "high"]}`). Ask for a field to test instead of having a later step read prose. Without `output` there is one field, `summary`.

**classify.** Write criteria that tell neighbours apart, with what does not belong. Below `uncertain_below_percent` the outcome is `uncertain`: give it a case, usually a person.

**approve.** Put the exact text or change in the message, since that is all the person sees. `ask` takes `"me"`, an email address or a Bonez user id. The write goes after the approval, never inside the agent step before it. Decide on purpose what silence does (`on_timeout`).

**wait.** An event wait ends on the first event that matches. A `check` reads an operation again and again until its condition holds; it cannot write. Both need a `timeout`. After a long wait, read the state again before acting: the starting event is old by then.

**for_each.** Steps inside refer to `{{item...}}` and `{{index}}`. One item failing does not stop the others. Limit the list where it is made.

**run_loop.** The other loop must be published and start on `loop.called`, with the input it takes.

## Order, outcomes and failure

- A step leads to the next one in its list. The end of a nested list leads to what follows its parent, so branches meet again by themselves.
- `next` changes that: a step's id, `"end"`, or one per outcome, such as `{"done": "end", "timed_out": "remind"}`.
- An empty or missing `else` carries on after the `if`. A missing `rejected` ends the run.
- `on_failure` is `"stop"` unless you write `"continue"`. Continue only past a step the rest does not need, and do not refer to its result after it.
- A step after a branch cannot count on a value that only one of the ways made.
