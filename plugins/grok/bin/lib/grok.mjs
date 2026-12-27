// Grok Build session reader (xAI's coding CLI, `grok`). Node 18+, built-ins only.
//
// WHAT IS DOCUMENTED. Grok saves every conversation under ~/.grok/sessions/, keyed by working directory
// (docs: Sessions). It reads Claude Code plugin hooks, so the plugin's SessionEnd / SessionStart commands run in
// it. The hook payload carries camelCase fields (`hookEventName`, `sessionId`, `cwd`, `workspaceRoot`) and every
// hook process gets GROK_HOOK_EVENT, GROK_SESSION_ID and GROK_WORKSPACE_ROOT in its environment.
// `grok export <session-id> [file]` writes a transcript as Markdown. SessionEnd's default hook timeout is 1.5 s,
// which is why the hook only hands the work to a detached worker.
//
// WHAT IS NOT. The docs do not describe the files inside ~/.grok/sessions/. Nothing here was checked against a
// real Grok install: the reader therefore accepts the shapes such a store plausibly has (a JSONL or JSON file per
// session, Anthropic-style content blocks, OpenAI-style tool calls, the role on the outer record or inside
// `message`), finds a session by the UUID in its path, and when no file yields a conversation it falls back to the
// documented `grok export`. tests/fixtures/grok-session.jsonl is a documented-schema stand-in, not a captured
// session. Verify against a real ~/.grok/sessions/ and narrow this reader when the format is known.
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, sep } from "node:path"

export const grokHome = () => process.env.GROK_HOME || join(homedir(), ".grok")
export const grokSessionsRoot = () => join(grokHome(), "sessions")
export const grokBin = () => process.env.BONEZ_GROK_BIN || "grok"

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const META_NAMES = new Set(["meta.json", "metadata.json", "session.json", "info.json", "session-info.json"])
const PREFERRED = ["messages.jsonl", "transcript.jsonl", "conversation.jsonl", "session.jsonl", "events.jsonl", "history.jsonl", "messages.json", "transcript.json", "conversation.json"]
const MAX_DEPTH = 6

function walk(dir, depth, out) {
  if (depth > MAX_DEPTH) return
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const p = join(dir, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(p, depth + 1, out)
    else if (/\.jsonl?$/.test(name)) out.push({ path: p, size: st.size, mtime: st.mtimeMs })
  }
}

// The session id of a path under the sessions root: the last UUID in it, else the file's own name.
export function grokIdFromPath(p, root = grokSessionsRoot()) {
  const rel = p.startsWith(root) ? p.slice(root.length) : p
  const segs = rel.split(/[\\/]/).filter(Boolean)
  for (let i = segs.length - 1; i >= 0; i--) {
    const m = segs[i].match(UUID)
    if (m) return m[0].toLowerCase()
  }
  return basename(p).replace(/\.jsonl?$/, "")
}

// The first folder under the root: Grok keys a workspace's sessions by its directory.
export function grokWorkspaceKey(p, root = grokSessionsRoot()) {
  if (!p.startsWith(root + sep)) return undefined
  const segs = p.slice(root.length + 1).split(sep)
  return segs.length > 1 ? segs[0] : undefined
}

// One transcript file per session: what its folder holds, the likeliest one first. A folder with meta files next
// to the transcript keeps them out of the list.
export function grokSessionFiles(root = grokSessionsRoot()) {
  const files = []
  walk(root, 0, files)
  const groups = new Map()
  for (const f of files) {
    if (META_NAMES.has(basename(f.path))) continue
    const id = grokIdFromPath(f.path, root)
    groups.set(id, [...(groups.get(id) ?? []), f])
  }
  const rank = (f) => {
    const i = PREFERRED.indexOf(basename(f.path))
    return i === -1 ? PREFERRED.length : i
  }
  return [...groups.entries()].map(([id, group]) => {
    const [best] = [...group].sort((a, b) => rank(a) - rank(b) || b.size - a.size)
    return { id, path: best.path, mtime: Math.max(...group.map((f) => f.mtime)) }
  })
}

export function findGrokSession(sessionId, root = grokSessionsRoot()) {
  if (!sessionId) return undefined
  const id = String(sessionId).toLowerCase()
  return grokSessionFiles(root).find((s) => s.id.toLowerCase() === id)?.path
}

// A Grok hook payload in the field names the other legs read (session_id, cwd, workspace_roots, transcript_path).
// Grok documents camelCase fields and GROK_* variables in the hook's environment; a Claude-style payload passes
// through. A value the payload lacks comes from the environment.
export function grokPayload(payload, env = process.env) {
  const text = (...values) => values.find((v) => typeof v === "string" && v)
  const root = text(payload.workspaceRoot, payload.workspace_root, env.GROK_WORKSPACE_ROOT, payload.cwd)
  return {
    ...payload,
    hook_event_name: text(payload.hook_event_name, payload.hookEventName, env.GROK_HOOK_EVENT),
    session_id: text(payload.session_id, payload.sessionId, env.GROK_SESSION_ID),
    cwd: text(payload.cwd, root),
    transcript_path: text(payload.transcript_path, payload.transcriptPath),
    ...(root && !payload.workspace_roots && { workspace_roots: [root] }),
  }
}

// ----------------------------------------------------------------------------------------- parsing

const ROLES = { user: "user", human: "user", assistant: "assistant", model: "assistant", grok: "assistant", agent: "assistant" }
const TEXT_BLOCKS = new Set(["text", "input_text", "output_text"])
const CALL_BLOCKS = new Set(["tool_use", "function_call", "tool_call"])
const RESULT_BLOCKS = new Set(["tool_result", "function_call_output", "tool_output"])

function roleOf(rec) {
  const raw = rec.role ?? rec.message?.role ?? rec.payload?.role ?? (rec.type === "user" || rec.type === "assistant" ? rec.type : undefined)
  return typeof raw === "string" ? ROLES[raw.toLowerCase()] : undefined
}

function asJson(value) {
  if (typeof value !== "string") return value ?? {}
  try {
    return JSON.parse(value)
  } catch {
    return { arguments: value }
  }
}

function toolCall(block, scrubber) {
  const fn = block.function ?? {}
  const input = scrubber.scrubValue(asJson(block.input ?? block.arguments ?? fn.arguments))
  return { role: "tool", tool: block.name ?? fn.name ?? "", text: JSON.stringify(input).slice(0, 4000),
    toolCallId: block.id || block.call_id || undefined, toolInput: input }
}

function toolResult(block, scrubber) {
  const c = scrubber.scrubValue(block.content ?? block.output ?? "")
  return { role: "tool", tool: "result", text: (typeof c === "string" ? c : JSON.stringify(c)).slice(0, 4000),
    toolResultFor: block.tool_use_id || block.call_id || block.tool_call_id || undefined, toolResult: c,
    toolError: block.is_error === true ? true : undefined }
}

function blocksToMessages(content, role, scrubber) {
  if (typeof content === "string") {
    const text = scrubber.scrubText(content)
    return text.trim() ? [{ role, text }] : []
  }
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (typeof block === "string") out.push(...blocksToMessages(block, role, scrubber))
    else if (!block || typeof block !== "object") continue
    else if (TEXT_BLOCKS.has(block.type) || (!block.type && typeof block.text === "string")) out.push(...blocksToMessages(block.text ?? "", role, scrubber))
    else if (CALL_BLOCKS.has(block.type)) out.push(toolCall(block, scrubber))
    else if (RESULT_BLOCKS.has(block.type)) out.push(toolResult(block, scrubber))
  }
  return out
}

function recordMessages(rec, scrubber) {
  if (!rec || typeof rec !== "object") return []
  if (CALL_BLOCKS.has(rec.type)) return [toolCall(rec, scrubber)]
  if (RESULT_BLOCKS.has(rec.type)) return [toolResult(rec, scrubber)]
  const role = roleOf(rec)
  if (!role) return []
  const msg = rec.message && typeof rec.message === "object" ? rec.message : rec
  const content = msg.content ?? rec.content ?? rec.payload?.content ?? rec.text ?? msg.text
  const out = blocksToMessages(content, role, scrubber)
  for (const call of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) out.push(toolCall({ type: "function_call", ...call }, scrubber))
  return out
}

function stampOf(rec) {
  const raw = rec.timestamp ?? rec.createdAt ?? rec.created_at ?? rec.time?.created ?? rec.ts
  const ms = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function rawRecords(text, path) {
  const whole = () => {
    try {
      const v = JSON.parse(text)
      if (Array.isArray(v)) return v
      for (const key of ["messages", "items", "events", "history", "conversation", "turns"]) if (Array.isArray(v?.[key])) return v[key]
      return v && typeof v === "object" ? [v] : undefined
    } catch {
      return undefined
    }
  }
  if (!path.endsWith(".jsonl")) {
    const v = whole()
    if (v) return v
  }
  const out = []
  for (const line of text.split("\n")) {
    const s = line.trim()
    if (!s) continue
    try {
      out.push(JSON.parse(s))
    } catch {
      // a transcript still being appended to can end mid-line
    }
  }
  return out
}

function cwdOf(rec) {
  for (const v of [rec?.cwd, rec?.workspaceRoot, rec?.workingDirectory, rec?.workspace_root, rec?.workspace?.path, rec?.metadata?.cwd, rec?.payload?.cwd]) {
    if (typeof v === "string" && v) return v
  }
}

function readHead(path, bytes = 65_536) {
  let fd
  try {
    fd = openSync(path, "r")
    const buf = Buffer.alloc(bytes)
    return buf.toString("utf8", 0, readSync(fd, buf, 0, bytes, 0))
  } catch {
    return ""
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// The working directory of a session: a field on its records or on a meta file beside it, else the workspace
// folder's name when that is an encoded path (the encoding is not documented, so only the plain ones count).
export function grokSessionCwd(path, root = grokSessionsRoot()) {
  const dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")))
  const candidates = [path]
  try {
    for (const name of readdirSync(dir)) if (META_NAMES.has(name)) candidates.push(join(dir, name))
  } catch {
    /* no siblings */
  }
  for (const file of candidates) {
    for (const rec of rawRecords(readHead(file), file).slice(0, 50)) {
      const cwd = cwdOf(rec)
      if (cwd) return cwd
    }
  }
  const key = grokWorkspaceKey(path, root)
  if (key) {
    let decoded = key
    try {
      decoded = decodeURIComponent(key)
    } catch {
      /* not percent-encoded */
    }
    if (/^(?:\/|[A-Za-z]:[\\/])/.test(decoded)) return decoded
  }
}

const HEADING = /^(?:#{1,6}\s*|\*\*)\W*(user|human|you|assistant|grok|agent|model|tool|result|thinking|reasoning)\b[^\n]*$/i

// `grok export` output. Its layout is not documented either: a heading per turn naming who spoke.
export function parseGrokMarkdown(text, scrubber) {
  const messages = []
  let role, buf = []
  const flush = () => {
    const body = buf.join("\n").trim()
    if (role && body) messages.push({ role, text: scrubber.scrubText(body) })
    buf = []
  }
  for (const line of text.split("\n")) {
    const m = HEADING.exec(line.trim())
    if (m) {
      flush()
      role = ROLES[m[1].toLowerCase()]
    } else buf.push(line)
  }
  flush()
  return messages
}

// The conversation in the shape every reader returns, or null: nothing said, or outside the capture scope.
export function parseGrokSession({ path, sessionId, scrubber, repos, scope, cwd, repoFor, root = grokSessionsRoot() }) {
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  const markdown = /\.(md|markdown)$/i.test(path)
  const messages = []
  let title = ""
  let first, last, found
  if (markdown) messages.push(...parseGrokMarkdown(text, scrubber))
  else {
    for (const rec of rawRecords(text, path)) {
      found ??= cwdOf(rec)
      const stamp = stampOf(rec ?? {})
      for (const m of recordMessages(rec, scrubber)) {
        if (stamp) m.ts = stamp
        messages.push(m)
      }
      if (stamp) {
        first ??= stamp
        last = stamp
      }
    }
  }
  const dir = found ?? cwd ?? (markdown ? undefined : grokSessionCwd(path, root))
  const workspace = cwd ?? dir
  for (const m of messages) {
    if (workspace) m.cwd = workspace
    if (!title && m.role === "user" && m.text) title = m.text.replace(/\s+/g, " ").trim().slice(0, 120)
  }
  if (!messages.length) return null
  if (scope === "repo" && !(workspace && repoFor(workspace, repos))) return null
  let createdAt = first, updatedAt = last
  if (!createdAt) {
    try {
      const st = statSync(path)
      createdAt = new Date(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs).toISOString()
      updatedAt = new Date(st.mtimeMs).toISOString()
    } catch {
      /* timestamps are optional */
    }
  }
  return {
    agent: "grok-build", sessionId: sessionId ?? grokIdFromPath(path, root), title, workspacePath: workspace,
    repo: workspace ? repoFor(workspace, repos) : undefined, createdAt, updatedAt, messages, sourcePath: path,
  }
}

// `grok export <id> <file>`: the documented way to read a session when its files cannot be. Returns the Markdown
// file's path, which the caller removes with `cleanup`.
export function exportGrokSession(sessionId) {
  if (!/^[\w-]{1,128}$/.test(sessionId ?? "")) return
  const dir = mkdtempSync(join(tmpdir(), "bonez-grok-"))
  const out = join(dir, `${sessionId}.md`)
  try {
    execFileSync(grokBin(), ["export", sessionId, out], { timeout: 15_000, stdio: "ignore", windowsHide: true, shell: process.platform === "win32" })
    if (existsSync(out)) return { path: out, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  } catch {
    /* grok is not installed, or does not know the session */
  }
  rmSync(dir, { recursive: true, force: true })
}
