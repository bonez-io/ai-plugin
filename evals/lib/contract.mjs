// The public Bonez MCP tools (41, including the four for callers with an Inbox) with their annotations, as the plugin's skills and the directories see them.
// `readOnly: false` marks a write. The stub gateway lists exactly these; the graders use the write set.
export const TOOLS = [
  ["search_system_model", true, false],
  ["get_system_model_record", true, false],
  ["query_system_model", true, false],
  ["get_system_model_schema", true, false],
  ["recall_memories", true, false],
  ["save_memory", false, false],
  ["close_memory", false, true],
  ["list_loops", true, false],
  ["get_loop", true, false],
  ["get_loop_run", true, false],
  ["get_loop_catalog", true, false],
  ["list_loop_resources", true, false],
  ["list_loop_events", true, false],
  ["save_loop_gap", false, false],
  ["create_loop", false, false],
  ["update_loop", false, true],
  ["publish_loop", false, true],
  ["run_loop", false, false],
  ["run_loop_trial", false, false],
  ["cancel_loop_run", false, true],
  ["retire_loop", false, true],
  ["restore_loop", false, false],
  ["delete_loop_draft", false, true],
  ["list_agents", true, false],
  ["get_agent", true, false],
  ["create_agent", false, false],
  ["update_agent", false, true],
  ["list_bonez_sessions", true, false],
  ["get_bonez_session", true, false],
  ["start_bonez_session", false, false],
  ["send_to_bonez_session", false, false],
  ["stop_bonez_session", false, true],
  ["list_skills", true, false],
  ["get_skill", true, false],
  ["save_skill", false, true],
  ["list_approvals", true, false],
  ["decide_approval", false, true],
  ["list_inbox_items", true, false],
  ["get_inbox_item", true, false],
  ["create_inbox_item", false, false],
  ["update_inbox_item", false, true],
].map(([name, readOnly, destructive]) => ({ name, readOnly, destructive }))

// What a server without drafts for agents does not have: creating a loop there publishes it. A case with
// `server: older` runs against a stub that lists the rest.
export const AUTHORING_TOOLS = ["publish_loop", "list_loop_resources", "list_loop_events", "restore_loop", "delete_loop_draft"]

export const PUBLIC_TOOL_NAMES = TOOLS.map((t) => t.name)
export const READ_TOOLS = TOOLS.filter((t) => t.readOnly).map((t) => t.name)
export const WRITE_TOOLS = TOOLS.filter((t) => !t.readOnly).map((t) => t.name)

// Names a gateway of the previous generation still answers, which the plugin's hooks may call. They are not
// part of the public contract; the stub serves them so a hook built before the rename still gets an answer.
export const LEGACY_READ = ["memory_recall", "system_model_search", "system_model_fetch", "system_model_query", "system_model_schema", "rules_read"]
export const LEGACY_WRITE = ["memory_save", "rules_write", "memory_cite", "vendor_write"]

export const ALL_WRITE = new Set([...WRITE_TOOLS, ...LEGACY_WRITE])

// The recall / System Model reads, grouped for the case files.
export const RECALL_TOOLS = ["recall_memories", "memory_recall"]
export const PRIOR_ART_TOOLS = ["search_system_model", "get_system_model_record", "query_system_model", "system_model_search", "system_model_fetch"]

// The plain Bonez tool name inside a harness's own name for an MCP tool, or null when the tool is not Bonez's.
//   Claude Code   mcp__plugin_bonez_bonez__recall_memories, mcp__bonez__recall_memories
//   Codex         { server: "bonez", tool: "recall_memories" }
//   Cursor        { providerIdentifier: "plugin-bonez-bonez", toolName: "recall_memories" }
//   OpenCode      bonez_recall_memories
export function bonezToolName(rawName, server) {
  if (typeof rawName !== "string" || !rawName) return null
  const known = new Set([...PUBLIC_TOOL_NAMES, ...LEGACY_READ, ...LEGACY_WRITE])
  const claude = rawName.match(/^mcp__([^_].*?)__(.+)$/)
  if (claude) return /bonez/i.test(claude[1]) ? claude[2] : null
  if (server !== undefined && server !== null) {
    if (!/bonez/i.test(String(server))) return null
    return rawName.replace(/^bonez_/, "")
  }
  const opencode = rawName.match(/^bonez_(.+)$/)
  if (opencode) return opencode[1]
  return known.has(rawName) ? rawName : null
}
