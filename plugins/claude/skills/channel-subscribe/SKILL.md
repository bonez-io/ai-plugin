---
name: channel-subscribe
description: Wait in the background when a merge, release, ticket or sibling edit on a watched entity could change the current task.
---

Prompt and file hooks deliver updates on the session's default channel automatically. For a separate, one-shot wait:

1. Call `channel_create` with a descriptive `name`, the host's `session_id`, and `entities` using actual graph keys (`file:owner/repo/path`, `pr:owner/repo#number`, or `ticket:<key>`). A key only gets updates from integrations enabled for the workspace. Save `channel_id` and `last_seen_seq`. Add or remove keys with `channel_bind` and `channel_unbind`.
2. Resolve the following path from **this skill's folder**, then run the helper in the harness's background shell and continue working. Allow at least 65 seconds for a 60-second wait. It uses the plugin's configured gateway and MCP read credential.

   `node "<skill folder>/../../bin/bonez-channel-listen.mjs" <channel_id> --since-seq <last_seen_seq> --timeout 60`

3. Read the notification on completion. Re-arm from the returned `next_since_seq` (also present on `timeout`) if still waiting. On no response retain the last received cursor. `closed` is terminal. Call `channel_close` when finished.
