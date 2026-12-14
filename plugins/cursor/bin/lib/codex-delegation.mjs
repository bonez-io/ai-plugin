// Delegated work in a Codex conversation: which pull requests it created, and through which delegated sessions.
//
// Reads only what Codex itself recorded: each rollout's first `session_meta` line (its own ID, its source and the
// parent it names), the tool calls with their linked results, and the turn events of a delegated session. Never
// transcript prose. What leaves this module: repository-qualified PR keys with the path of delegated session IDs
// that created them, and one record per verified delegated session (its ID, its immediate parent's ID, ISO
// timestamps and a three-word outcome). No title, prompt, command, tool output, directory or file path is returned.
//
// The caller supplies everything that needs trust: the root's rollout path and session ID, the scope-checked
// working directory, the PR recognizer (`creation`) and the safe candidate rollout paths (`rollouts`, lazy, called
// only when a delegated session has to be found). Nothing is read before the caller has consent and scope.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import zlib from "node:zlib"

// The same limits as opencode/delegation.js (tests/codex_delegation.test.mjs pins that they stay equal).
export const MAX_CHILDREN = 128
export const MAX_DEPTH = 8
export const MAX_PRS = 128
const MAX_READS = 2 * MAX_CHILDREN

// Bounds on what is read: one rollout, the whole walk, one line, and the candidate list.
export const MAX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_LINE_CHARS = 4 * 1024 * 1024
const MAX_COMMAND_CHARS = 16 * 1024
const MAX_CANDIDATES = 100_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const STEM = /^(?:rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/
const FILE = /^rollout-.+-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl(\.zst)?$/
const AGENT_PATH = /^\/root(?:\/[a-z0-9_]{1,64}){1,8}$/
const PR_KEY = /^[a-zA-Z0-9-]{1,39}\/[\w.-]{1,100}#[1-9]\d{0,9}$/
const SHELL_TOOLS = new Set(["shell", "shell_command", "exec_command", "container.exec"])
const ROOT_SHELLS = /^(?:ba|z|da|k)?sh$/
const ROOT_THREAD_SOURCES = new Set(["subagent", "guardian_review", "memory_consolidation"])

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value)
const uuidOf = value => (typeof value === "string" && UUID.test(value.toLowerCase()) ? value.toLowerCase() : undefined)

const iso = value => {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN
  const date = Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined
}

const samePath = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || !isAbsolute(a) || !isAbsolute(b)) return false
  const norm = p => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p))
  return norm(a) === norm(b)
}

// ------------------------------------------------------------------------------------------------ reading

// One rollout, plain or zstd, read through a descriptor that refuses a symbolic link, only if it is a regular file
// within the size bounds. { text } or { fail: "unavailable" | "budget" }. Never throws.
function readRollout(path, budget) {
  if (typeof path !== "string" || !path || path.includes("\0") || !isAbsolute(path) || !/\.jsonl(?:\.zst)?$/.test(path)) {
    return { fail: "unavailable" }
  }
  const compressed = path.endsWith(".zst")
  let fd
  try {
    if (lstatSync(path).isSymbolicLink()) return { fail: "unavailable" }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > (compressed ? MAX_COMPRESSED_BYTES : MAX_FILE_BYTES)) return { fail: "unavailable" }
    if (budget.bytes + stat.size > MAX_TOTAL_BYTES) return { fail: "budget" }
    budget.bytes += stat.size
    const buffer = Buffer.allocUnsafe(stat.size)
    let filled = 0
    while (filled < stat.size) {
      const n = readSync(fd, buffer, filled, stat.size - filled, filled)
      if (n <= 0) break
      filled += n
    }
    const raw = buffer.subarray(0, filled)
    if (!compressed) return { text: raw.toString("utf8") }
    if (typeof zlib.zstdDecompressSync !== "function") return { fail: "unavailable" }
    return { text: zlib.zstdDecompressSync(raw, { maxOutputLength: MAX_FILE_BYTES }).toString("utf8") }
  } catch {
    return { fail: "unavailable" }
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* nothing to release */ }
  }
}

// ------------------------------------------------------------------------------------------------ tool shapes

const outputText = output => {
  if (typeof output === "string") return output
  if (!Array.isArray(output)) return undefined
  return output.map(part => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "")).filter(Boolean).join("\n")
}

const quote = word => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

// The command line a shell call ran, as one string: a command string as it is, an argument list as the script of
// `bash -lc <script>` or else quoted back into a line.
function commandOf(name, args) {
  if (!isObject(args)) return undefined
  const value = name === "exec_command" ? args.cmd : args.command
  let command
  if (typeof value === "string") command = value
  else if (Array.isArray(value) && value.length > 0 && value.every(word => typeof word === "string")) {
    const shell = value[0].split(/[\\/]/).at(-1)
    command = value.length === 3 && ROOT_SHELLS.test(shell) && /^-[a-z]*c$/.test(value[1]) ? value[2] : value.map(quote).join(" ")
  }
  return command && command.length <= MAX_COMMAND_CHARS ? command : undefined
}

const TRUNCATED = /…\d+ (?:tokens|chars) truncated…|command output truncated for persistence|^Warning: truncated output/m
const HEADERS = [
  // `shell` / `shell_command`: "Exit code: N", "Wall time: …", optional "Total output lines: N" (only when cut), "Output:".
  { re: /^Exit code: (-?\d{1,5})\nWall time: [\d.]+ seconds\n(Total output lines: \d+\n)?Output:\n/, exit: 1, cut: 2 },
  // `exec_command` / `write_stdin`: chunk, wall time, an exit code only once the process ended, "Output:".
  { re: /^(?:Chunk ID: [0-9a-f]+\n)?Wall time: [\d.]+ seconds\n(?:Process exited with code (-?\d{1,5})\n)?(?:Process running with session ID \d+\n)?(?:Original token count: \d+\n)?Output:\n/, exit: 1 },
]

// { output, exit, truncated } of a shell call's result. The exit code comes only from the header Codex writes before
// "Output:", never from the output itself, so a command that prints "Exit code: 0" proves nothing.
function execResult(raw) {
  const text = outputText(raw)
  if (text === undefined) return { output: "", exit: undefined, truncated: false }
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text)
      if (isObject(parsed) && typeof parsed.output === "string" && isObject(parsed.metadata) && Number.isInteger(parsed.metadata.exit_code)) {
        return { output: parsed.output, exit: parsed.metadata.exit_code, truncated: TRUNCATED.test(parsed.output) }
      }
    } catch { /* not the legacy JSON form */ }
  }
  for (const { re, exit, cut } of HEADERS) {
    const match = re.exec(text)
    if (!match) continue
    const body = text.slice(match[0].length)
    return { output: body, exit: match[exit] === undefined ? undefined : Number(match[exit]), truncated: TRUNCATED.test(body) || Boolean(cut && match[cut]) }
  }
  return { output: text, exit: undefined, truncated: TRUNCATED.test(text) }
}

// A spawn result is the JSON text Codex writes on success: { agent_id, nickname } or, with path-addressed agents,
// { task_name, … }. A failure is a plain sentence and links nothing.
function spawnResult(raw) {
  const text = outputText(raw)
  if (typeof text !== "string" || !text.startsWith("{") || text.length > 4096) return undefined
  let parsed
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (!isObject(parsed)) return undefined
  if (parsed.agent_id !== undefined) return uuidOf(parsed.agent_id) ? { id: uuidOf(parsed.agent_id) } : undefined
  if (typeof parsed.task_name === "string" && AGENT_PATH.test(parsed.task_name)) return { path: parsed.task_name }
  return undefined
}

// ------------------------------------------------------------------------------------------------ one rollout

const threadSpawn = source => {
  if (!isObject(source)) return undefined
  const sub = source.subagent ?? source.sub_agent
  return isObject(sub) && isObject(sub.thread_spawn) ? sub.thread_spawn : undefined
}

// What a rollout's source says about the thread: "root" for a conversation a person started, otherwise a delegated
// or internal one (a review, a compaction helper, a guardian, a spawned agent).
function sourceKind(meta) {
  const source = meta.source
  if (typeof source === "string") return /^(?:sub_?agent|internal)/i.test(source) ? "delegated" : "root"
  if (isObject(source)) return Object.keys(source).some(key => /^(?:sub_?agent|internal)$/i.test(key)) ? "delegated" : "root"
  return "root"
}

// Streams one rollout's lines once. `accept(meta)` sees the first line's meta and may stop the read by returning
// anything but true. Returns { meta, verdict } or { meta, calls, ... } for an accepted rollout.
function analyze(text, { creation, skip, accept }) {
  const entry = { prs: [], children: [], callIds: new Set(), ambiguous: 0, unresolved: 0, conflicted: 0, overflow: false, switched: false, outcome: "unknown", updated: undefined }
  const pending = new Map()
  const dead = new Set()
  const spawns = []
  const activity = new Map()
  let meta
  let startOrdinal
  let turn
  const inherited = id => skip.some(set => set.has(id))

  for (let at = 0; at <= text.length;) {
    let end = text.indexOf("\n", at)
    if (end < 0) end = text.length
    const line = text.slice(at, end).trim()
    at = end + 1
    if (!line || line.length > MAX_LINE_CHARS) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    if (!isObject(record) || typeof record.type !== "string") continue
    const payload = record.payload
    if (!meta) {
      if (record.type !== "session_meta" || !isObject(payload)) return { noMeta: true }
      meta = payload
      const verdict = accept(meta)
      if (verdict !== true) return { meta, verdict }
      startOrdinal = Number.isInteger(meta.subagent_history_start_ordinal) ? meta.subagent_history_start_ordinal : undefined
      continue
    }
    if (startOrdinal !== undefined && Number.isInteger(record.ordinal) && record.ordinal < startOrdinal) continue
    const stamp = iso(record.timestamp)
    if (stamp) entry.updated = stamp
    if (!isObject(payload)) continue

    if (record.type === "turn_context") {
      if (typeof payload.cwd === "string" && !samePath(payload.cwd, meta.cwd)) entry.switched = true
      continue
    }
    if (record.type === "event_msg") {
      const kind = payload.type
      if (kind === "task_started" || kind === "turn_started") turn = "unknown"
      else if (kind === "task_complete" || kind === "turn_complete") turn = "completed"
      else if (kind === "turn_aborted") turn = "failed"
      else if (kind === "sub_agent_activity" && payload.kind === "started" && uuidOf(payload.agent_thread_id) && AGENT_PATH.test(String(payload.agent_path))) {
        const ids = activity.get(payload.agent_path) ?? new Set()
        ids.add(uuidOf(payload.agent_thread_id))
        activity.set(payload.agent_path, ids)
      }
      continue
    }
    if (record.type !== "response_item") continue

    const callId = typeof payload.call_id === "string" && payload.call_id.length <= 256 ? payload.call_id : undefined
    if (!callId) continue
    if (inherited(callId)) continue
    const type = payload.type

    if (type === "function_call" || type === "local_shell_call") {
      if (pending.has(callId) || dead.has(callId)) {
        pending.delete(callId)
        dead.add(callId)
        entry.ambiguous++
        continue
      }
      entry.callIds.add(callId)
      if (type === "local_shell_call") {
        const command = isObject(payload.action) && payload.action.type === "exec" ? commandOf("shell", { command: payload.action.command }) : undefined
        if (command) pending.set(callId, { shell: command })
        continue
      }
      let args
      try { args = JSON.parse(payload.arguments) } catch { args = undefined }
      if (SHELL_TOOLS.has(payload.name)) {
        const command = commandOf(payload.name, args)
        if (command) pending.set(callId, { shell: command })
      } else if (payload.name === "spawn_agent" && (payload.namespace === undefined || payload.namespace === "multi_agent_v1")) {
        pending.set(callId, { spawn: true })
      }
      continue
    }

    if (type === "function_call_output") {
      const call = pending.get(callId)
      if (!call) continue
      pending.delete(callId)
      dead.add(callId)
      if (call.shell !== undefined) {
        const { output, exit, truncated } = execResult(payload.output)
        let found
        try { found = creation({ command: call.shell, output, exit, truncated }) } catch { found = { ambiguous: true } }
        if (isObject(found) && typeof found.key === "string" && PR_KEY.test(found.key)) {
          if (entry.prs.length < MAX_PRS) entry.prs.push(found.key)
          else entry.overflow = true
        } else if (found !== undefined && found !== null) entry.ambiguous++
      } else if (call.spawn) {
        const ref = spawnResult(payload.output)
        if (ref) {
          if (spawns.length < MAX_CHILDREN + 1) spawns.push(ref)
          else entry.overflow = true
        }
      }
    }
  }
  if (!meta) return { noMeta: true }

  // A path-addressed spawn names no thread; the thread is the one Codex recorded as started at exactly that path.
  const seen = new Set()
  for (const ref of spawns) {
    let id = ref.id
    if (!id) {
      const ids = activity.get(ref.path)
      if (!ids || ids.size === 0) { entry.unresolved++; continue }
      if (ids.size > 1) { entry.conflicted++; continue }
      id = [...ids][0]
    }
    if (seen.has(id)) continue
    seen.add(id)
    entry.children.push({ id, path: ref.path })
  }
  entry.outcome = turn ?? "unknown"
  return { meta, entry }
}

// ------------------------------------------------------------------------------------------------ the walk

const EMPTY = () => ({ createdPrs: [], delegatedSessions: [], truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 })

// Evidence for one Codex conversation: { createdPrs: [{ pr, via }], delegatedSessions: [{ id, parentId, createdAt?,
// updatedAt?, outcome }], truncated, ambiguous, excluded, unavailable, isChild? }.
//   - `isChild: true` marks a rollout that is itself a delegated session (a spawned agent, a review, an internal
//     helper) or a fork of another thread: it must not be saved as an independent conversation, and nothing is read
//     from it.
//   - A delegated session counts only when Codex itself says so: its own first line names the thread and the parent
//     that spawned it, its working directory and repository are the root's, and the parent's successful spawn result
//     (or, for path-addressed agents, the recorded start at that path) names it. A claim that fails this is
//     `excluded`; it never blocks the real parent. A rollout that cannot be found or read is `unavailable`.
//   - Cycles and repeats are walked once. At most MAX_CHILDREN sessions, MAX_DEPTH levels and MAX_PRS creations, and
//     a byte budget; anything beyond sets `truncated` instead of being dropped silently.
//   - `ambiguous` counts creations that could not be told apart from something else, and a tool call ID that two
//     calls claimed. The counts stay on this computer.
//   - IDs of delegated sessions are the lowercase thread UUIDs Codex assigns; the first level's `parentId` is
//     `sessionId` exactly as given.
export async function collectCodexEvidence({ transcriptPath, sessionId, cwd, creation, rollouts } = {}) {
  const result = EMPTY()
  const label = typeof sessionId === "string" && sessionId.length <= 128 ? sessionId : undefined
  const rootId = label ? STEM.exec(label)?.[1]?.toLowerCase() : undefined
  if (!rootId || typeof creation !== "function") return { ...result, unavailable: 1 }

  const budget = { bytes: 0 }
  const root = readRollout(transcriptPath, budget)
  if (root.fail) return { ...result, unavailable: 1 }

  let rootMeta
  const first = analyze(root.text, {
    creation,
    skip: [],
    accept(meta) {
      rootMeta = meta
      if (isChildMeta(meta)) return "child"
      if (uuidOf(meta.id) !== rootId) return "mismatch"
      if (meta.session_id !== undefined && uuidOf(meta.session_id) !== rootId) return "child"
      if (!samePath(meta.cwd, cwd ?? meta.cwd)) return "scope"
      return true
    },
  })
  if (first.noMeta) return { ...result, unavailable: 1 }
  if (first.verdict === "child") return { ...result, isChild: true }
  if (first.verdict === "mismatch") return { ...result, unavailable: 1 }
  if (first.verdict) return { ...result, excluded: 1 }
  if (first.entry.switched) return { ...result, excluded: 1 }

  const tree = { id: rootId, label, cwd: rootMeta.cwd, repository: repositoryOf(rootMeta) }
  const found = new Map()
  const nodes = new Map()
  const asked = new Set()
  let index

  const candidates = id => {
    if (!index) {
      index = new Map()
      let list
      try { list = rollouts?.() } catch { list = undefined }
      if (!Array.isArray(list)) index.failed = true
      else {
        for (const path of list.slice(0, MAX_CANDIDATES)) {
          const base = typeof path === "string" ? path.split(/[\\/]/).at(-1) : ""
          const match = FILE.exec(base)
          if (!match) continue
          const key = match[1].toLowerCase()
          const stem = base.replace(/\.zst$/, "")
          const group = index.get(key) ?? new Map()
          // A plain file and its compressed twin are one rollout; the plain one is read.
          if (!group.has(stem) || match[2] === undefined) group.set(stem, path)
          index.set(key, group)
        }
      }
    }
    return index.failed ? undefined : [...(index.get(id)?.values() ?? [])]
  }

  function scan(id, entry, path, skip) {
    result.ambiguous += entry.ambiguous
    result.unavailable += entry.unresolved
    result.excluded += entry.conflicted
    if (entry.overflow) result.truncated = true
    for (const key of entry.prs) {
      if (found.has(key)) {
        // Repeated tool results in one session are one receipt. Two distinct creators are not a tie to break.
        const prior = found.get(key)
        if (prior && prior.at(-1) !== path.at(-1)) {
          found.set(key, null)
          result.ambiguous++
        }
        continue
      }
      if (found.size >= MAX_PRS) result.truncated = true
      else found.set(key, path)
    }
    for (const { id: child, path: agentPath } of entry.children) {
      if (child === tree.id || nodes.has(child) || asked.has(`${id}>${child}`)) continue
      if (path.length >= MAX_DEPTH || nodes.size >= MAX_CHILDREN || asked.size >= MAX_READS) {
        result.truncated = true
        continue
      }
      asked.add(`${id}>${child}`)
      try {
        const files = candidates(child)
        if (!files || files.length === 0) { result.unavailable++; continue }
        if (files.length > 1) { result.excluded++; continue }
        const read = readRollout(files[0], budget)
        if (read.fail === "budget") { result.truncated = true; continue }
        if (read.fail) { result.unavailable++; continue }
        const own = analyze(read.text, {
          creation,
          skip,
          accept: meta => confirms(meta, { child, parent: id, agentPath }, tree) || "excluded",
        })
        if (own.noMeta) { result.unavailable++; continue }
        if (own.verdict || own.entry.switched) { result.excluded++; continue }
        const created = iso(own.meta.timestamp)
        nodes.set(child, {
          id: child,
          parentId: id === tree.id ? tree.label : id,
          ...(created && { createdAt: created }),
          ...(own.entry.updated && { updatedAt: own.entry.updated }),
          outcome: own.entry.outcome,
        })
        scan(child, own.entry, [...path, child], [...skip, own.entry.callIds])
      } catch {
        // An unreadable child must not prevent saving the main conversation.
        result.unavailable++
      }
    }
  }
  scan(tree.id, first.entry, [], [first.entry.callIds])

  return {
    ...result,
    createdPrs: [...found].filter(([, via]) => via !== null).map(([pr, via]) => ({ pr, via })),
    delegatedSessions: [...nodes.values()],
  }
}

// A conversation that is itself delegated or forked. A fork that names its source thread, a thread that names a
// parent, a spawned or internal source, and the thread sources Codex gives its own helper threads.
export function isChildMeta(meta) {
  if (sourceKind(meta) === "delegated") return true
  if (meta.parent_thread_id !== undefined && meta.parent_thread_id !== null) return true
  if (meta.forked_from_id !== undefined && meta.forked_from_id !== null) return true
  return typeof meta.thread_source === "string" && ROOT_THREAD_SOURCES.has(meta.thread_source)
}

const repositoryOf = meta => {
  const url = isObject(meta.git) && typeof meta.git.repository_url === "string" ? meta.git.repository_url : undefined
  return url ? url.replace(/(?:\.git)?\/*$/, "").toLowerCase() : undefined
}

// Whether a rollout's own first line confirms what its parent's call claimed.
function confirms(meta, { child, parent, agentPath }, root) {
  if (uuidOf(meta.id) !== child) return false
  const spawn = threadSpawn(meta.source)
  if (!spawn || uuidOf(spawn.parent_thread_id) !== parent) return false
  if (meta.parent_thread_id !== undefined && meta.parent_thread_id !== null && uuidOf(meta.parent_thread_id) !== parent) return false
  // A spawned agent that inherited its parent's context names that parent; a fork of anything else is a fork.
  if (meta.forked_from_id !== undefined && meta.forked_from_id !== null && uuidOf(meta.forked_from_id) !== parent) return false
  if (meta.session_id !== undefined && uuidOf(meta.session_id) !== root.id) return false
  if (agentPath !== undefined) {
    const own = typeof meta.agent_path === "string" ? meta.agent_path : spawn.agent_path
    if (own !== agentPath) return false
  }
  if (!samePath(meta.cwd, root.cwd)) return false
  const repository = repositoryOf(meta)
  if (root.repository && repository && repository !== root.repository) return false
  return true
}
