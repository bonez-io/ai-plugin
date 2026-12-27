# Testing a loop

**`ready` is not proof.** It means publishing will succeed: names, rights and connections are right. It does not mean the loop does what was meant.

**A trial** (`run_loop_trial`) runs the draft on a real past event. Reads really happen. Writes are checked and held, agents and models do not start, nobody is asked or told, and waits do not wait. Use `wait_seconds` to get the outcome in the same call.

1. **Pick the event.** Without one it takes the newest that fits. When the person means a certain ticket or pull request, find it with `list_loop_events` and send its `event_log_id`. Do not replace a requested event with another. A loop started by hand takes `input` instead.
2. **Give the agent steps results.** Since no agent runs, `outputs` says what each returned, by step id: `{"assess": {"verdict": "urgent", "note": "Checkout is down"}}`. `choices` picks a classify label or an approval's answer, such as `{"sign-off": "rejected"}`.
3. **Try each way through that matters**, at least: the usual case, the case where nothing should happen, and a rejection when there is an approval.
4. **Read each step.** `ran` is a real read, `held` a write with what it would have sent, `mocked` used your value, `not started` did nothing. Look at the text of the held writes: an empty value there is a wrong reference.

A trial that did not start says why; fix that instead of running the loop live.

A step can stop only because an earlier write was held, so the value it needs was never made. The answer then says that a trial cannot tell. That is no reason to run the loop for real: tell the person what stays unproven, and offer the run. The same goes for publishing after a trial that failed: the answer names the step and why, so say it.

**What a trial cannot show:** how well the agents do their task, whether the other system accepts the write, and how often the loop will start. Say this to the person. To see the agents work, a real run is needed, with the person's yes. Point its writes at a quiet channel or a test project first when they reach other people.

**A real run**: `run_loop`, with `input` for a loop started by hand or an `event_log_id` for one started by an event. Its effects are real, and an event the loop has already handled may be handled twice.
