---
name: remember
description: Save a fact, rule, decision or gotcha to your team's Bonez memory
argument-hint: "<what to remember>"
---

# /bonez:remember

Save to the team's memory: **$ARGUMENTS**

1. If no text was given, ask what to remember. Rewrite it as one or two sentences that stand alone, with dates written out, and choose a `kind`: `rule` (also for a convention), `skill`, `procedure`, `gotcha`, `decision`, `fact`, `preference`, `note` (the default) or `flow`. Every save needs `content` and a one-line `description`.
2. Find the record it is about with `search_system_model` (a file, symbol, ticket or pull request), and check `recall_memories` for a similar memory. If one exists, offer to update it instead of adding another.
3. Show the person the wording, the kind, the anchor and the scope (personal, or the whole organization), and ask them to confirm. Running this command asks you to save, so a confirmation of the wording is enough. Do not choose the organization scope without their agreement.
4. Call `save_memory`. Report what was saved, linking its name to the Bonez record link returned with it when available. If a record to anchor it to cannot be found, say so instead of using an unrelated one.
5. Never save secrets or credentials, even when given in the text. Say why and leave them out.

To retire a memory that is wrong, use `close_memory` after the person agrees. See the `remembering` skill.
