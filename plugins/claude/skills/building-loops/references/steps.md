# Steps

Each step has exactly one key that says its kind. `id` is optional, and needed when another step refers to it. For the current fields of a kind and a working example, read `get_loop_catalog` with `section: "steps"`; for one operation's inputs and result, read it with `operation_type`.

| Kind | Shape | Use it for |
|---|---|---|
| `agent` | `agent` (a handle), `task`, `rights`, `output`, `input` | reading and judging |
| `action` | `action` (an operation), `resources`, `input`, `config` | one exact read or write, no model |
| `if` | `if` (a condition), `then`, `else` | one question about values you have |
| `switch` | a list of `{when, steps}`, `else` | several cases, the first that holds wins |
| `classify` | a question, `labels` (name to criteria), `input`, `uncertain_below_percent`, `cases` | a model picks one name |
| `approve` | the message, `ask` (a list of people), `timeout`, `on_timeout`, `rejected` | a person decides |
| `wait` | `{"for": "2d"}`, or `{event, match, ...}`, or `{check, until, ...}` | time, an event, or a state |
| `for_each` | a reference to a list, `steps`, `concurrency` | the same steps per item |
| `run_loop` | a loop's name, `input`, `timeout` | a part several loops share |
| `kind` | any step of the full form, as it is | what the simple form cannot say |

**agent.** `task` is this job in fixed words; how the agent behaves belongs to the agent. References do not go in the task: name the values in `input` and speak of them there ("the ticket given in `ticket`"). Without `input` it gets the starting event. `output` names the fields later steps use: a type (`"boolean"`, `"string[]"`, `"string?"` when it may be missing), or the words it may be (`["low", "high"]`). Ask for a field to test instead of having a later step read prose. Without `output` there is one field, `summary`.

**classify.** The question is fixed words too; what it judges goes in `input`. Write criteria that tell neighbours apart, with what does not belong. When the model is less sure than `uncertain_below_percent` (60 when left out) the outcome is `uncertain`: give it a case, usually a person.

**approve.** Put the exact text or change in the message, since that is all the person sees. `ask` takes `"me"`, an email address or a Bonez user id. The write goes after the approval, never inside the agent step before it. Decide on purpose what silence does: `on_timeout` is `"stop"`, or `"continue"` to go on without an answer.

**wait.** An event wait ends on the first event that matches. A `check` reads an operation again and again until its condition holds; it cannot write. Say how long with `timeout`, and with `on_timeout` whether the time running out stops the run or is a way on. `match` says which event ends an event wait: `{"check_run.head_sha": "{{trigger.pull_request.head_sha}}"}`. Left out, the wait is for an event about what the run is about, when the event can be, and `filled` says so; when it does not, any such event ends it. After a long wait, read the state again before acting: the starting event is old by then.

**for_each.** Steps inside refer to `{{item...}}` and `{{index}}`; no `for_each` goes inside another. One item failing does not stop the others. Limit the list where it is made.

**run_loop.** The other loop must be published, start on `loop.called` with the `input` it takes, and say what it gives back in its own top-level `output`. Read that as `{{<step>.output.summary}}`.

## Order, outcomes and failure

- A step leads to the next one in its list. The end of a nested list leads to what follows its parent, so branches meet again by themselves.
- `next` changes that, by outcome: `{"arrived": "end", "timed_out": "remind"}` names a step's id or `"end"`. An outcome left out keeps its way. To go back and do steps again, say how often: `{"changes": {"to": "draft", "max_rounds": 3, "then": "end"}}`.
- Outcomes: most steps end `done`. A wait ends `arrived` for an event or a time, `met` for a check. An approval ends `approved` or `rejected`, a classify step with its label or `uncertain`. Any of them can also end `failed`, and those with a time limit `timed_out`.
- An empty or missing `else` carries on after the `if`. A rejected approval ends the run, after its `rejected` steps when there are some; it never goes on to what was to be approved.
- `on_failure` is `"stop"` unless you write `"continue"`. Continue only past a step the rest does not need, and do not refer to its result after it.
- A step after a branch cannot count on a value that only one of the ways made. `"{{a.text || b.text}}"`, as a value of its own, takes it from the step that ran.
