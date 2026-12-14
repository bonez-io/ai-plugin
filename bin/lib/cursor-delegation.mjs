// Cursor's side of delegated-work evidence. What leaves this module, and only this: one record per verified delegated
// session (its ID, the root's ID as its parent, ISO file times and a three-word outcome) and counts. No title, prompt,
// command, tool output, path or child transcript is ever returned.
//
// WHAT CURSOR RECORDS (from Cursor's hook documentation, bug reports answered by Cursor staff and independent readers of
// the on-disk format; no real history was read to write this):
//   - A conversation's transcript is `<data dir>/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`, one JSON record per
//     line: `{"role","message":{"content":[{"type":"text"|"tool_use", ...}]}}`, and `{"type":"turn_ended","status":
//     "success"|"error"|"aborted"}` (not written for every turn, and dropped again by the next full rewrite).
//   - A subagent's transcript is `<id>/subagents/<subagent id>.jsonl`, in the same format. Its lines carry no ids, so the
//     folder is the only parent link. Subagent ids are v4 UUIDs. Cursor can also write a second, top-level transcript for
//     the same subagent, and a self-forked subagent reuses its parent's id.
//   - A `tool_use` has a name (`Shell`) and an input, and NO id and NO RESULT. Cursor does not write tool results to the
//     transcript. It hands them to hooks (`postToolUse`, `afterShellExecution`) while they run, and the command line
//     keeps them in a per-chat SQLite store. This plugin saves neither.
// So a pull request creation cannot be verified from a transcript: there is no exit status and no output to match. This
// module never reports one, and never calls `creation`. A `gh pr create` that was run is counted in `unavailable`, with
// the reason `tool-results-not-recorded`, and a `tool_result` block (which Cursor does not write) is not believed.
// When Cursor writes results, or the plugin saves hook receipts, `creation` is where they go.
import { constants } from "node:fs"
import { lstat, open, opendir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"

// The limits of opencode/delegation.js. Cursor's layout records a single level, so MAX_DEPTH is never reached and
// MAX_PRS never limits anything while no creation can be verified; they are kept so the callers share one vocabulary.
export const MAX_CHILDREN = 128
export const MAX_DEPTH = 8
export const MAX_PRS = 128
// Directory entries looked at in one folder, however many of them are children.
const MAX_LIST = 4 * MAX_CHILDREN
const MAX_SIBLINGS = 2048
const MAX_ROOT_BYTES = 8 * 1024 * 1024
const MAX_CHILD_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const TAIL_BYTES = 64 * 1024
const MAX_LINE = 1024 * 1024

const ROOT_ID = /^[A-Za-z0-9_-]{1,200}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CHILD_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const CREATE = /\bgh\s+pr\s+create\b/
const OUTCOMES = { success: "completed", error: "failed" }

export const NO_TOOL_RESULTS = "tool-results-not-recorded"
export const WORKSPACE_UNKNOWN = "workspace-unknown"
export const TRANSCRIPT_UNREADABLE = "transcript-unreadable"
export const CHILD_UNREADABLE = "child-unreadable"
export const CHILD_CHECK_INCOMPLETE = "child-check-incomplete"

class Unverified extends Error {}

// Cursor names a project folder after the workspace path with every run of characters other than ASCII letters and digits
// turned into one "-", and none at either end (the rule bonez-session-sync.mjs uses to find a workspace's transcripts).
const slugOf = path => path.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
const isWindows = path => /^\/?[A-Za-z]:([\\/]|$)/.test(path) || path.startsWith("\\\\")
const sameSlug = (slug, cwd) => slug === slugOf(cwd) || (isWindows(cwd) && slug.toLowerCase() === slugOf(cwd).toLowerCase())

const lines = text => text.split("\n").map(l => l.trim()).filter(Boolean)

// Up to `cap` bytes from the start (complete lines only when the file is longer), and its last line. Refuses anything
// that is not a regular file, a symlink included, and a file swapped for another after the check.
async function readTranscript(path, cap) {
  const before = await lstat(path)
  if (!before.isFile()) throw new Unverified()
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const st = await handle.stat()
    if (!st.isFile() || (before.ino && (st.ino !== before.ino || st.dev !== before.dev))) throw new Unverified()
    const whole = st.size <= cap
    const buffer = Buffer.alloc(Math.min(st.size, cap))
    let read = 0
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read)
      if (!bytesRead) break
      read += bytesRead
    }
    let text = buffer.toString("utf8", 0, read)
    let last
    if (whole) {
      last = lines(text).at(-1)
    } else {
      text = text.slice(0, text.lastIndexOf("\n") + 1)
      const tail = Buffer.alloc(Math.min(TAIL_BYTES, st.size))
      const { bytesRead } = await handle.read(tail, 0, tail.length, st.size - tail.length)
      const part = tail.toString("utf8", 0, bytesRead)
      const cut = part.indexOf("\n")
      last = cut === -1 ? undefined : lines(part.slice(cut + 1)).at(-1)
    }
    const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs
    return { lines: lines(text), last, truncated: !whole, bytes: read, createdAt: Math.min(born, st.mtimeMs), updatedAt: st.mtimeMs }
  } finally {
    await handle.close()
  }
}

function record(line) {
  if (!line || line.length > MAX_LINE) return
  try {
    const value = JSON.parse(line)
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return
  }
}

const isTranscriptRecord = r =>
  r?.type === "turn_ended" || ((r?.role === "user" || r?.role === "assistant") && r.message !== null && typeof r.message === "object")

// Shell calls that ran `gh pr create`: what was asked, whose result Cursor did not record. Never a receipt.
function attempts(records) {
  let found = 0
  for (const line of records) {
    const r = record(line)
    if (r?.role !== "assistant" || !Array.isArray(r.message?.content)) continue
    for (const block of r.message.content) {
      const command = block?.type === "tool_use" && /^shell$/i.test(block.name ?? "") ? block.input?.command : undefined
      if (typeof command === "string" && CREATE.test(command) && !/--dry-run/.test(command)) found++
    }
  }
  return found
}

const outcome = last => {
  const r = record(last)
  return OUTCOMES[r?.type === "turn_ended" ? r.status : undefined] ?? "unknown"
}

const iso = ms => {
  const date = Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined
}

// Whether another conversation of this workspace holds `subagents/<id>.jsonl`: then `id` is that conversation's subagent,
// and what sits at the top level is its second copy. Only the one path per folder is looked at, and no content.
async function isSubagentCopy(transcripts, id) {
  if (!UUID.test(id)) return { found: false, complete: true }
  let seen = 0
  const dir = await opendir(transcripts)
  try {
    for await (const entry of dir) {
      if (++seen > MAX_SIBLINGS) return { found: false, complete: false }
      if (!entry.isDirectory() || entry.name === id || !ROOT_ID.test(entry.name)) continue
      const copy = await lstat(join(transcripts, entry.name, "subagents", `${id}.jsonl`)).catch(error => {
        if (error.code !== "ENOENT") throw error
      })
      if (copy?.isFile()) return { found: true, complete: true }
    }
  } finally {
    await dir.close().catch(() => {})
  }
  return { found: false, complete: true }
}

// Even without repository information a top-level copy must never be sent as a root.
export async function cursorRootAllowed(path, id) {
  const dir = dirname(path)
  if (!UUID.test(id) || basename(dirname(dir)) !== "agent-transcripts" || basename(dir) !== id || basename(path) !== `${id}.jsonl`) return true
  const copy = await isSubagentCopy(dirname(dir), id).catch(() => ({ complete: false }))
  return copy.complete && !copy.found
}

// The delegation of one Cursor conversation: { createdPrs: [{ pr, via }], delegatedSessions: [{ id, parentId, createdAt?,
// updatedAt?, outcome }], truncated, ambiguous, excluded, unavailable, unavailableReasons?, isChild? }.
//   - `isChild: true` (and nothing else) for a subagent's own transcript, or the top-level copy of one: it is part of its
//     root and never a conversation of its own. A fork of a conversation cannot be told from the original (Cursor
//     records no parent for it), so it is not flagged.
//   - `createdPrs` stays empty while Cursor records no tool results (see above). Each unverifiable `gh pr create` is one
//     `unavailable`; `unavailableReasons` names why, in a fixed vocabulary: `tool-results-not-recorded` (final: no result
//     will ever exist), `workspace-unknown`, `transcript-unreadable`, `child-unreadable` and `child-check-incomplete`
//     (retryable). `ambiguous` stays 0: nothing was matched, so nothing was unclear.
//   - `excluded` counts what Cursor's layout does not confirm: a path, id or workspace that is not this conversation's,
//     a symlink, an entry that is not `<uuid>.jsonl`, a file that is not a transcript, a child reusing the root's id.
//   - Reads are bounded (limits above); anything cut short sets `truncated`.
// The caller has already checked the capture scope. `cwd` is used only to confirm the transcript belongs to that
// workspace. Links written inside a transcript (a resumed task, a path in text) are never followed.
export async function collectCursorEvidence({ transcriptPath, sessionId, cwd, creation } = {}) {
  void creation
  const out = { createdPrs: [], delegatedSessions: [], truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }
  const reasons = new Set()
  const result = (extra = {}) => ({ ...out, ...(reasons.size && { unavailableReasons: [...reasons] }), ...extra })
  const unavailable = (reason, count = 1) => {
    out.unavailable += count
    reasons.add(reason)
  }
  const refuse = () => {
    out.excluded++
    return result()
  }

  if (typeof transcriptPath !== "string" || !transcriptPath || transcriptPath.includes("\0")) return refuse()
  const segments = transcriptPath.split(/[\\/]/)
  if (segments.slice(0, -1).includes("subagents")) return result({ isChild: true })

  const [file, id, folder, slug, projects] = [-1, -2, -3, -4, -5].map(i => segments.at(i))
  if (!isAbsolute(transcriptPath) || segments.slice(1).some(s => s === "" || s === "." || s === "..") ||
      typeof sessionId !== "string" || !UUID.test(sessionId) || id !== sessionId || file !== `${sessionId}.jsonl` ||
      folder !== "agent-transcripts" || projects !== "projects") return refuse()
  if (typeof cwd !== "string" || !cwd) {
    unavailable(WORKSPACE_UNKNOWN)
    return result()
  }
  if (!sameSlug(slug, cwd)) return refuse()

  const rootDir = dirname(transcriptPath)
  let budget = MAX_TOTAL_BYTES
  try {
    if (!(await lstat(rootDir)).isDirectory()) return refuse()
    const copy = await isSubagentCopy(dirname(rootDir), sessionId).catch(() => ({ found: false, complete: false }))
    if (copy.found) return result({ isChild: true })
    if (!copy.complete) unavailable(CHILD_CHECK_INCOMPLETE)
    const root = await readTranscript(transcriptPath, MAX_ROOT_BYTES)
    budget -= root.bytes
    if (root.truncated) out.truncated = true
    if (!isTranscriptRecord(record(root.lines[0]))) return refuse()
    const n = attempts(root.lines)
    if (n) unavailable(NO_TOOL_RESULTS, n)
  } catch (error) {
    if (error instanceof Unverified) return refuse()
    unavailable(TRANSCRIPT_UNREADABLE)
    return result()
  }

  const subagents = join(rootDir, "subagents")
  const names = []
  try {
    if (!(await lstat(subagents)).isDirectory()) return refuse()
    let listed = 0
    const dir = await opendir(subagents)
    try {
      for await (const entry of dir) {
        if (++listed > MAX_LIST) {
          out.truncated = true
          break
        }
        const match = entry.isFile() ? CHILD_FILE.exec(entry.name) : null
        if (match) names.push(match[1])
        else out.excluded++
      }
    } finally {
      await dir.close().catch(() => {})
    }
  } catch (error) {
    if (error?.code !== "ENOENT") unavailable(CHILD_UNREADABLE)
    return result()
  }

  names.sort()
  if (names.length > MAX_CHILDREN) out.truncated = true
  for (const child of names.slice(0, MAX_CHILDREN)) {
    if (child === sessionId) {
      out.excluded++
      continue
    }
    try {
      const read = await readTranscript(join(subagents, `${child}.jsonl`), Math.max(TAIL_BYTES, Math.min(MAX_CHILD_BYTES, budget)))
      budget -= read.bytes
      if (!isTranscriptRecord(record(read.lines[0]))) {
        out.excluded++
        continue
      }
      if (read.truncated) out.truncated = true
      const n = attempts(read.lines)
      if (n) unavailable(NO_TOOL_RESULTS, n)
      out.delegatedSessions.push({
        id: child, parentId: sessionId,
        ...(iso(read.createdAt) && { createdAt: iso(read.createdAt) }),
        ...(iso(read.updatedAt) && { updatedAt: iso(read.updatedAt) }),
        outcome: outcome(read.last),
      })
    } catch (error) {
      if (error instanceof Unverified) out.excluded++
      else unavailable(CHILD_UNREADABLE)
    }
  }
  return result()
}
