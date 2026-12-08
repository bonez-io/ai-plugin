// Render native recall on the host's context-bearing events. If no page is available, retain
// the local guidance for a read via the host's own signed-in MCP server. Cursor can add context
// at sessionStart and postToolUse, but not beforeSubmitPrompt.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { originRepo } from "./lib/git.mjs"
import { connection, fileRefs, folderVerdict, outsideNotice, recall, joined } from "./lib/system-model.mjs"

const host = process.argv[2]

// The repository the session works in, from the folder the host names (Cursor names workspace roots).
// Never this process's own working directory: an installed plugin can sit inside a checkout of its own.
function sessionRepo(event) {
  const roots = event.workspace_roots
  const dir = typeof event.cwd === "string" && event.cwd ? event.cwd : Array.isArray(roots) ? roots[0] : undefined
  if (typeof dir !== "string" || !dir) return
  try {
    return originRepo(dir)
  } catch {
    // Not a Git checkout, or no origin: the call goes without a repository.
  }
}

// The one seed call, as the arguments to send. `message` is a placeholder the agent fills in.
const seedCall = (repo, session) => "memory_recall with " +
  JSON.stringify({ ...(repo && { repo }), message: "<the task in one sentence>", ...(session && { session }) })
const ownWords = "Write message yourself, as one sentence that names the task; never send empty arguments."

// Claude Code and Cursor add no seed of their own (see the top), so there the agent is asked to fetch it.
const seedStep = (call) => host === "codex"
  ? `call ${call} once, as soon as the task is known. A Bonez seed already in context was loaded before the task existed: it holds your own memories and work in flight, and this call adds what the team learned about the task`
  : `call ${call} once, before planning: no Bonez seed is added to this session for you`
const start = (call) => "For standalone questions, answer directly. When engineering work depends on project context, " + seedStep(call) + ". " + ownWords + " Match the project or ticket, then system_model_fetch its WorkItem for decisions and next steps. Follow a linked session, ticket or PR when it can verify the decision. When targeted recall reports session_activity, use its file, action and timestamp to identify overlapping work before editing. Before changing a function, recall its exact symbol path and repo-qualified file as refs, with message for the task, unless the hook already supplied their records. Use system_model_search to resolve ambiguous names. Open a relevant saved Memory to check the constraint and source. Cite records used; call memory_cite once with only the saved Memory handles that informed your work."
const firstPrompt = (call) => "If this prompt starts engineering work that depends on project context, call " + call + " once before planning, on the signed-in Bonez server. " + ownWords + " For a standalone question, answer directly."
const namedFile = "If this task requires understanding or changing the named code, before planning or editing use the signed-in Bonez memory_recall tool with refs for that file and the named symbol when known, and message for the task in one sentence. Reuse records already supplied for the same target. Open relevant saved Memory handles with system_model_fetch. In the plan, account for constraints and any session_activity on that exact file. Cite a saved Memory with memory_cite once if you used it."
const touch = "Use Bonez records delivered for this file. If none arrived and the file matters to the task, call memory_recall with refs for its owner/repo/path and message, the current task in one sentence (send refs alone if the server refuses message with refs). A file lookup includes memories attached to its symbols. For a particular function use its exact symbol path (owner/repo/path::symbol). Batch related refs and reuse earlier reads. Open a relevant memory before applying its constraint; fetch the target if another session may be editing it."

// Claude Code's first prompt of a session, told apart by an empty marker file named by a hash of the
// session id. The file is created exclusively, so only the prompt that made it gets the reminder. A
// session with no id, or a folder that cannot be written, gets none: a reminder on every prompt is worse.
const MARKER_MAX_AGE_MS = 3 * 24 * 3600_000
const markerDir = () => join(process.env.CLAUDE_PLUGIN_DATA || tmpdir(), "bonez-recall")
function isFirstPrompt(event) {
  if (typeof event.session_id !== "string" || !event.session_id) return false
  try {
    mkdirSync(markerDir(), { recursive: true, mode: 0o700 })
    writeFileSync(join(markerDir(), createHash("sha256").update(event.session_id).digest("hex").slice(0, 32)), "", { flag: "wx", mode: 0o600 })
    return true
  } catch {
    return false
  }
}
// A session start sweeps the markers of sessions older than three days.
function pruneMarkers() {
  try {
    for (const name of readdirSync(markerDir())) {
      const file = join(markerDir(), name)
      if (Date.now() - statSync(file).mtimeMs > MARKER_MAX_AGE_MS) unlinkSync(file)
    }
  } catch {
    // No marker yet.
  }
}

// Once session capture has announced this session (its start succeeded), the gateway records the
// session's own reads and edits, and recall would show them back as overlapping work. Name the
// session so the model leaves it out. Before that, or on a gateway that refused the start (one
// that would also refuse the `session` argument), the text stays as it was.
async function announced(event) {
  if (host !== "claude" && host !== "cursor" && host !== "codex") return
  try {
    const { announcedSessionId } = await import("./bonez-session-sync.mjs")
    return announcedSessionId(host, event) || undefined
  } catch {
    // Capture is not set up, or its file is missing: no session is named.
  }
}
const thisSession = (id) => id
  ? ` This session's id is ${JSON.stringify(id)}. Pass "session": ${JSON.stringify(id)} to every memory_recall call. An Active sessions row or session_activity that carries this id is this session itself, not overlapping work.`
  : ""
try {
  const event = JSON.parse(readFileSync(0, "utf8").trim())
  const name = event.hook_event_name
  // The seed call for this session: its repository is looked up only when a context names the call.
  const call = (session) => seedCall(sessionRepo(event), session)
  // The context for this event, given the announced session's id (or none).
  let context
  let native
  const cwd = event.cwd || event.workspace_roots?.[0]
  const label = event.session_id || event.conversation_id
  // Another organization's repository: no recall request (it would send this prompt and these file paths to the
  // signed-in organization's server), and the agent is told why once, at the start and on the first prompt.
  const verdict = await folderVerdict(cwd)
  if (verdict.inOrg === false) {
    const starting = name === "SessionStart" || name === "sessionStart"
    const first = host === "claude" && name === "UserPromptSubmit" && typeof event.prompt === "string" && isFirstPrompt(event)
    if (starting && host === "claude") pruneMarkers()
    if (starting || first) {
      const text = outsideNotice(verdict)
      process.stdout.write(JSON.stringify(host === "cursor" ? { additional_context: text }
        : { hookSpecificOutput: { hookEventName: name, additionalContext: text } }))
    }
    process.exit(0)
  }
  if ((name === "UserPromptSubmit" && typeof event.prompt === "string") || (host === "cursor" && name === "sessionStart")) {
    native = await recall(host, { event: "UserPromptSubmit", cwd, session: label, prompt: event.prompt })
  }
  if (name === "SessionStart" || name === "sessionStart") {
    context = connection() && typeof label === "string" && /^[\w-]{1,128}$/.test(label)
      ? () => `Use the Bonez brief when one arrives. For a separate wait, pass session_id ${JSON.stringify(label)} to channel_create.`
      : (session) => start(call(session))
    if (host === "claude") pruneMarkers()
  }
  // The first prompt is where a task first exists. A plan can also finish before the first Read, so
  // concrete path mentions get an opportunity to retrieve their symbol constraints. Neither copies
  // prompt content into hook output.
  if (host === "claude" && name === "UserPromptSubmit" && typeof event.prompt === "string") {
    const parts = []
    if (isFirstPrompt(event)) parts.push((session) => firstPrompt(call(session)))
    if (/(?:^|[\s`(])(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,12}\b/i.test(event.prompt)) parts.push(() => namedFile)
    if (parts.length) context = (session) => parts.map((part) => part(session)).join(" ")
  }
  if ((name === "PostToolUse" || name === "postToolUse") &&
      ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"].includes(event.tool_name)) {
    const refs = fileRefs(event.tool_name, event.tool_input, cwd)
    native = await recall(host, { event: "PostToolUse", cwd, session: label, refs })
    const ref = refs[0]
    if (ref) context = () => touch + " File ref (data): " + JSON.stringify(ref)
    else if (host !== "claude") context = () => touch
  }
  if (host === "claude" && name === "PostToolUse" && event.tool_name === "mcp__plugin_bonez_bonez__system_model_fetch") {
    context = () => "When a Memory states a prerequisite, preserve it in the plan. Check the source before assigning meaning to missing evidence. If this was a WorkItem and the user asked what happened, open a SessionWorkedOn neighbor or linked ticket/PR before answering. A session with only a title and status supplies attribution; use the WorkItem summary for the decision and say where the detail came from. Before sending an answer that uses a saved Memory, call memory_cite once. Pass only handles from the Memory records you relied on (id m:...), never the WorkItem, Session or ticket handles. Skip this tool entirely if you used only those other records. Cite the sources in your answer."
  }
  if (context || native) {
    const session = !native && await announced(event)
    const text = native ? joined(native) : context(session) + thisSession(session)
    if (!text) process.exit(0)
    const output = host === "cursor" ? { additional_context: text }
      : { hookSpecificOutput: { hookEventName: name, additionalContext: text } }
    process.stdout.write(JSON.stringify(output))
  }
} catch {
  // A malformed event is advisory. The session-context skill also teaches both lookups.
}
