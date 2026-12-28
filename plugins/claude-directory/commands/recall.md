---
name: recall
description: Show what your team saved in Bonez about this repository, a topic, or a file
argument-hint: "[topic, file or ticket]"
---

# /bonez:recall

Look up what the team already knows. Argument (optional): **$ARGUMENTS**

1. Call `recall_memories`. With a topic, send `repo` (the `owner/repo` of the working folder, left out when there is none) and `message` (the topic, or the task in one sentence). With a file path, a symbol path (`owner/repo/path::symbol`) or a ticket or pull request key, send it as `refs` together with that `message`. With no argument, use the repository and what the person is working on.
2. Open the one to three most relevant results with `get_system_model_record`: a work item for its decisions and open questions, a memory for its full wording and date.
3. Tell the person where things stand: the rules and decisions that apply, the gotchas, the work in flight and who else touched it, and what is still open. Cite each source by its name linked to the Bonez record link returned with it. A bare handle is for tool input, not a link. If no link is available, use the name alone.
4. If nothing matched, say so and offer one rephrasing with `search_system_model`. Nothing matching is not proof that nothing is known. If a call failed, report the error.
