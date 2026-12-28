---
name: reviewing-with-team-rules
description: Checks a review against the team's saved rules and decisions. Use when asked to review a pull request, diff or change, to check whether code follows the team's conventions, or to judge whether a non-trivial change is ready to merge or sign off. Reads the rules and memories attached to the changed files, applies them, and cites each one in the comments.
---

# Reviewing with team rules

A review that applies only generic taste misses what the team already decided about how its code should look, ship and fail. Rules and decisions are saved as memories. This skill reads the ones that apply to the change, then reviews.

## Before reading the diff

1. List the changed files and the repository.
2. Call `recall_memories` with the repository, the changed file paths as `refs` (up to eight per call; batch the rest), and a `message` that says what the change is, in one sentence. Memories of kind `rule` are the team's standing rules for that scope; decisions and gotchas on the touched code come back too.
3. Open the ones that bear on the diff with `get_system_model_record`: wording, date, basis and whether the code has changed since.
4. For a shared symbol or public contract, size the reach with `finding-prior-art-and-owners` (callers, tests) and let it set the review bar. A three-caller helper and a contract with hundreds of dependents differ.

## Judgment

- **A rule outranks a default.** Flag violations of the team's rules before style preferences, and cite the rule so the author sees it is the team's, not yours.
- **Check deliberate oddness.** Before flagging something strange, see whether a saved decision explains it. If one does, cite it and do not flag.
- **Known gotchas on the touched files** are the most valuable review comments.
- **Memories can be wrong.** A rule that looks stale, contradicted by the code or by a newer memory is a finding too. Tell the author, and offer to retire or replace it through `remembering`; do not change it silently.
- **Say what you could not check.** If a recall fails or returns nothing, the review ran without team rules. Say so in the summary. Empty means nothing matched, not that no rules exist.
- **Do not dig into every line.** Spend the depth on the risky parts of the diff.

## Citing

Name the source of every rule-based or memory-based comment. Link the name to the full Bonez record link returned with it so the author can read it. Reading a memory through these tools records the citation. If no link is available, use the name alone. Never invent a link.

## Related

- Context for the task before coding: `recalling-team-context`.
- Saving a new rule or decision from the review: `remembering`.
