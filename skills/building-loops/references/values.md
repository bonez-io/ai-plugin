# References and conditions

## References

| Written | Means |
|---|---|
| `{{review.summary}}` | a field an earlier step returned |
| `{{trigger.issue.title}}` | a field of what started the run: the event, or the input it was given |
| `{{item.number}}`, `{{index}}` | inside `for_each`: the current item, and its place |
| `{{run.x}}` | about the run itself |
| `{{review}}` | everything the step returned |
| `{{result.x}}` | in a wait's `until`: what the check read |

- A string that is only one reference keeps its type: `"{{item.number}}"` stays a number. With any other text around it, it becomes text.
- An action's fields are written as the operation names them: `{{open.html_url}}`. Read them in the catalog before you refer to them; a field that is not listed cannot be counted on.
- Refer only to steps that have always run by then. Inside a branch, that includes the steps before the branch.
- To write two braces as text, write `\{{`.
- `"{{quick.text || thorough.text}}"` is the first of them that ran. It is a whole value, never part of a longer text.
- A list cannot hold a reference (`["{{a.x}}"]`): give the whole list as one reference.
- What a reference cannot say (a filtered list, a person's address) can be written as a source object of the full form in the same place.

## Conditions

`{"value": "{{assess.verdict}}", "op": "equals", "to": "urgent"}`

- `op` is `equals` when left out. Others include `not_equals`, `in`, `contains`, `gt`, `lt`, `exists` and `empty`; the catalog's `conditions` section has them all.
- `to` is a fixed value or another reference. `ignore_case: true` compares text without regard to case.
- Every one of several: `{"all": [{...}, {...}]}`. For either of two, use two cases of a `switch`, or `in` with a list.
- A value that is not there makes every condition false, `not_equals` too. Only `not_exists` holds for it.
- For a list of things, `each` names the field to test and `items` says `"any"` or `"all"` of them.
- The same conditions work on a trigger's `when`, in `if`, in `switch` and in a wait's `until`.
- A condition on text an agent wrote freely is fragile. Have the agent return a yes or no, a number, or one of a few names.

Durations are seconds, or `"90s"`, `"15m"`, `"4h"`, `"2d"`.
