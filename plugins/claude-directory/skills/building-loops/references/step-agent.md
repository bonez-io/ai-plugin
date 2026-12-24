# The agent of a step

An agent is who does a step: its voice, judgement and skills. What to do, and with which rights, is written on the step. So one agent serves many loops.

- **Use one that exists.** `list_agents`, then `get_agent` for its instructions. Name it by its handle, never by a guess from its display name.
- **Create one only when none fits**, and only after the person agrees: it is shared with the organization. `create_agent` requires `handle` (lowercase letters, digits and hyphens; it cannot change later) and `display_name`. Optional: `description`, `persona` (its standing instructions), `skills[]` (saved skills to give it), `plugins[]`, `rig` (the model tier) and `avatar`. Creating it starts nothing.
- **Keep the job out of the persona.** The job, the places and the rights go on the step.
- **Changing one reaches every loop that uses it.** `update_agent` takes `handle`, the fields to change and `expected_version` (from `get_agent`), and refuses when someone changed the agent since. Lists replace the whole list. Say which loops are affected and wait for a yes. To change one loop only, change that step's `task`.
