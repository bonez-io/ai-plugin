// Render native recall on the host's context-bearing events, with this computer's Bonez sign-in (lib/credential.mjs):
// the repository at a session's start, the task on a prompt, the file on a touch. One process per event, so a file
// touch also records the session's presence (what the separate session-sync tool hook used to do). Records already
// shown in a session are not shown again. With no sign-in the guidance stays local text that asks the agent to read
// through the host's own signed-in MCP server. Cursor can add context at sessionStart and postToolUse, but not
// beforeSubmitPrompt.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { originRepo } from "./lib/git.mjs"
import { computerConnection, fileRefs, folderVerdict, outsideNotice, recall, joined } from "./lib/system-model.mjs"
import { forgetSeen, pruneSeen, unseen } from "./lib/seen.mjs"
import { record } from "./lib/telemetry.mjs"
import { credentialFile } from "./lib/credential.mjs"

const host = process.argv[2]
const startedAt = Date.now()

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
const seedCall = (repo, session) => "recall_memories with " +
  JSON.stringify({ ...(repo && { repo }), message: "<the task in one sentence>", ...(session && { session }) })
const ownWords = "Write message yourself, as one sentence that names the task; never send empty arguments."

// Claude Code and Cursor add no seed of their own (see the top), so there the agent is asked to fetch it.
const seedStep = (call) => host === "codex"
  ? `call ${call} once, as soon as the task is known. A Bonez seed already in context was loaded before the task existed: it holds your own memories and work in flight, and this call adds what the team learned about the task`
  : `call ${call} once, before planning: no Bonez seed is added to this session for you`
const start = (call) => "When engineering work depends on project context, " + seedStep(call) + ". " + ownWords + " Match the project or ticket, then get_system_model_record its WorkItem for decisions and next steps. Follow a linked session, ticket or PR when it can verify the decision. When recall reports session_activity, use its file, action and timestamp to identify overlapping work before editing. Before changing a function, recall its exact symbol path and repo-qualified file as refs, with message for the task, unless the hook already supplied their records. Use search_system_model to resolve ambiguous names. Open a relevant saved Memory to check the constraint and source."
const firstPrompt = (call) => "If this prompt starts engineering work that depends on project context, call " + call + " once before planning, on the signed-in Bonez server. " + ownWords
const namedFile = "If this task requires understanding or changing the named code, before planning or editing use the signed-in Bonez recall_memories tool with refs for that file and the named symbol when known, and message for the task in one sentence. Reuse records already supplied for the same target. Open relevant saved Memory handles with get_system_model_record. In the plan, account for constraints and any session_activity on that exact file."
const touch = "Use Bonez records delivered for this file. If none arrived and the file matters to the task, call recall_memories with refs for its owner/repo/path and message, the current task in one sentence (send refs alone if the server refuses message with refs). A file lookup includes memories attached to its symbols. For a particular function use its exact symbol path (owner/repo/path::symbol). Batch related refs and reuse earlier reads. Open a relevant memory before applying its constraint; fetch the target if another session may be editing it."

// What Bonez says at a session's start when it recalled for the repository: what it holds, and what comes next.
// Factual: no instruction to the agent.
function connected(repo, empty) {
  const where = repo ? ` for ${repo}` : ""
  return empty
    ? `Bonez is connected${where}. It has no saved records for this repository yet; records are added as the team saves them.`
    : `Bonez is connected${where}. The records above are what it holds for this repository. Records for files opened in this session and for each prompt's task are added as they are found; search and recall tools can fetch more.`
}

// Claude Code's first prompt of a session, told apart by an empty marker file named by a hash of the
// session id. The file is created exclusively, so only the prompt that made it gets the reminder. A
// session with no id, or a folder that cannot be written, gets none: a reminder on every prompt is worse.
const MARKER_MAX_AGE_MS = 3 * 24 * 3600_000
const markerDir = () => join(process.env.CLAUDE_PLUGIN_DATA || tmpdir(), "bonez-recall")
const markerFile = (event) => join(markerDir(), createHash("sha256").update(`${host}:${event.session_id}`).digest("hex").slice(0, 32))
function isFirstPrompt(event) {
  if (typeof event.session_id !== "string" || !event.session_id) return false
  try {
    mkdirSync(markerDir(), { recursive: true, mode: 0o700 })
    writeFileSync(markerFile(event), "", { flag: "wx", mode: 0o600 })
    return true
  } catch {
    return false
  }
}
// A cleared or compacted conversation starts over: its next prompt is a first prompt again.
function forgetFirstPrompt(event) {
  try {
    if (typeof event.session_id === "string" && event.session_id) unlinkSync(markerFile(event))
  } catch {
    // no marker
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
  ? ` This session's id is ${JSON.stringify(id)}. Pass "session": ${JSON.stringify(id)} to every recall_memories call. An Active sessions row or session_activity that carries this id is this session itself, not overlapping work.`
  : ""

// Codex turns a plugin's hooks off after every update until the person approves them again, and a hook that is off
// cannot say so. So the line is shown once per plugin version, at a session start while the hooks do run.
const CODEX_REVIEW_HOOKS = "Bonez: after each plugin update Codex turns its hooks off until you approve them again. Run /hooks (or Review hooks in the app) and approve Bonez."
async function codexTrustLine() {
  if (host !== "codex") return
  try {
    const { pluginVersion } = await import("./bonez-session-sync.mjs")
    const version = pluginVersion()
    if (!version) return
    const file = join(credentialFile().replace(/[^/\\]+$/, ""), "hook-state", "codex-trust.json")
    const seen = (() => { try { return JSON.parse(readFileSync(file, "utf8")) } catch { return {} } })()
    if (seen.version === version) return
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify({ version }), { mode: 0o600 })
    return CODEX_REVIEW_HOOKS
  } catch {
    // The line is advisory.
  }
}

// One count per hook run, only when the setting leaves telemetry on (lib/telemetry.mjs).
const count = async (hook, items, ok) => {
  try {
    const { pluginVersion } = await import("./bonez-session-sync.mjs")
    await record({ harness: host, version: pluginVersion(), hook, items, ms: Date.now() - startedAt, ok })
  } catch {
    // Counts are never worth a failed hook.
  }
}

const FILE_TOOLS = ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]

try {
  const event = JSON.parse(readFileSync(0, "utf8").trim())
  const name = event.hook_event_name
  const starting = name === "SessionStart" || name === "sessionStart"
  const touching = (name === "PostToolUse" || name === "postToolUse") && FILE_TOOLS.includes(event.tool_name)
  // The same event also records which files the session touched for teammates (when session capture is on).
  if (touching) {
    try {
      const { recordToolUse } = await import("./bonez-session-sync.mjs")
      recordToolUse(host, event)
    } catch {
      // Capture is not set up, or its file is missing.
    }
  }
  // The seed call for this session: its repository is looked up only when a context names the call.
  const call = (session) => seedCall(sessionRepo(event), session)
  // The context for this event, given the announced session's id (or none).
  let context
  let native
  let hook
  let shown = 0
  let total = 0
  const cwd = event.cwd || event.workspace_roots?.[0]
  const label = event.session_id || event.conversation_id
  // Another organization's repository: no recall request (it would send this prompt and these file paths to the
  // signed-in organization's server), and the agent is told why once, at the start and on the first prompt.
  const verdict = await folderVerdict(cwd)
  if (verdict.inOrg === false) {
    const first = host === "claude" && name === "UserPromptSubmit" && typeof event.prompt === "string" && isFirstPrompt(event)
    if (starting && host === "claude") pruneMarkers()
    if (starting || first) {
      const text = outsideNotice(verdict)
      process.stdout.write(JSON.stringify(host === "cursor" ? { additional_context: text }
        : { hookSpecificOutput: { hookEventName: name, additionalContext: text } }))
    }
    process.exit(0)
  }
  const signedIn = Boolean(await computerConnection())
  // What this session was shown is dropped from a page before it is cut to its budget.
  const filter = (text) => {
    const page = unseen(label, text)
    shown = page.items
    total = page.total
    return page.text
  }
  if (starting) {
    pruneSeen()
    // A cleared or compacted conversation no longer holds what it was shown.
    if (event.source === "clear" || event.source === "compact") {
      forgetSeen(label)
      forgetFirstPrompt(event)
    }
    if (host === "claude") pruneMarkers()
  }
  // Recall runs at a session's start (the repository), on its first prompt (the task) and on a file touch (the
  // file); a page leaves out what the session already has.
  const prompting = name === "UserPromptSubmit" && typeof event.prompt === "string"
  const first = prompting && isFirstPrompt(event)
  if (starting || first) {
    hook = starting ? "session-start" : "prompt"
    native = await recall(host, { event: "UserPromptSubmit", cwd, session: label, prompt: starting ? undefined : event.prompt }, computerConnection, { filter })
  }
  if (starting) {
    const repo = sessionRepo(event)
    // Signed in: what Bonez holds for the repository, said as fact. Otherwise the agent is asked to recall itself.
    context = signedIn && typeof label === "string" && /^[\w-]{1,128}$/.test(label)
      ? native ? () => (!native.brief && !native.update && total > 0 ? "" : connected(repo, !native.brief && !native.update)) : () => ""
      : (session) => start(call(session))
  }
  // The first prompt is where a task first exists. A plan can also finish before the first Read, so
  // concrete path mentions get an opportunity to retrieve their symbol constraints. Neither copies
  // prompt content into hook output.
  if (host === "claude" && prompting) {
    const parts = []
    if (first && !native) parts.push((session) => firstPrompt(call(session)))
    if (/(?:^|[\s`(])(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,12}\b/i.test(event.prompt)) parts.push(() => namedFile)
    if (parts.length) context = (session) => parts.map((part) => part(session)).join(" ")
  }
  if (touching) {
    hook = "file-touch"
    const refs = fileRefs(event.tool_name, event.tool_input, cwd)
    native = await recall(host, { event: "PostToolUse", cwd, session: label, refs }, computerConnection, { filter })
    const ref = refs[0]
    if (ref) context = () => touch + " File ref (data): " + JSON.stringify(ref)
    else if (host !== "claude") context = () => touch
    // The records arrived with this event: the reminder to go and look for them would only repeat them.
    if (native && signedIn) context = undefined
  }
  if (host === "claude" && name === "PostToolUse" && event.tool_name === "mcp__plugin_bonez_bonez__get_system_model_record") {
    context = () => "When a Memory states a prerequisite, preserve it in the plan. Check the source before assigning meaning to missing evidence. If this was a WorkItem and the user asked what happened, open a SessionWorkedOn neighbor or linked ticket/PR before answering. A session with only a title and status supplies attribution; use the WorkItem summary for the decision and say where the detail came from. Cite the sources in your answer."
  }
  const trust = starting ? await codexTrustLine() : undefined
  if (hook) await count(hook, shown, Boolean(native) || !signedIn)
  if (context || native || trust) {
    const session = !native && context && await announced(event)
    const text = [native && joined(native), context && context(session) + (context && !native ? thisSession(session) : "")].filter(Boolean).join("\n")
    if (!text && !trust) process.exit(0)
    const output = host === "cursor" ? { additional_context: text }
      : { ...(text && { hookSpecificOutput: { hookEventName: name, additionalContext: text } }), ...(trust && { systemMessage: trust }) }
    process.stdout.write(JSON.stringify(output))
  }
} catch {
  // A malformed event is advisory. The skills teach both lookups.
}
