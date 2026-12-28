# Servers without `publish_loop`

These servers have no drafts for you: `create_loop` and a changed `spec` in `update_loop` **publish at once and switch the loop on**. So the person's yes to the whole loop comes before the call, not after.

1. Look for an existing loop (`list_loops`) and for agents (`list_agents`). Read what can be built with `get_loop_catalog`: triggers, actions, steps, rights, rules.
2. Write the **full form** (`flow_version: "v2alpha1"`, with `nodes` and `edges`), as the `create_loop` schema describes. The simple form is refused here. The surest pattern is a similar loop of the organization, read with `get_loop`.
3. Call `create_loop` with `dry_run: true`. Fix the errors it names and repeat until it is valid. This saves nothing, and does not prove the connections work.
4. Tell the person the name, what starts it, what it reads and writes, the `rights` in the answer, and that it goes live at once. Wait for a clear yes.
5. Send the same `spec` with `dry_run: false`. Read it back with `get_loop`, and pass on any warning.

To change one, read it with `get_loop`, change only what was asked in its `spec`, and send all of it with `expected_revision`, first as a dry run. `state` alone pauses or resumes.

If the server has `run_loop_trial`, it tries the live version of a loop with `published: true`: reads happen, writes are held, no agent starts.

Everything about choosing steps, narrow rights, not doing things twice and missing capabilities in the skill's main page holds here too.
