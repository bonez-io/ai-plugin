// Inspect Claude Code's own delegation records for one main session, never transcript prose. What leaves this module:
// repository-qualified PR keys with the path of delegated agent IDs that created them, and one record per verified
// delegated agent (its ID, its immediate parent's ID, ISO timestamps and a three-word outcome). No title, prompt,
// command, tool output, directory or child transcript is ever returned.
//
// Called after the caller has verified capture scope and consent. It reads only the main transcript the caller names
// and, for a link it can verify, `<project>/<session>/subagents/agent-<id>.jsonl` and `.meta.json`. It writes nothing.
//
// Accepted records (Claude Code 2.1.x transcripts: one JSON object per line, split on "\n" only):
//   - the main transcript `<project>/<session id>.jsonl`; its id is the file name stem and must equal `sessionId`;
//   - an `assistant` record whose message.content holds a `tool_use` block { id, name: "Agent" | "Task" | "Bash", input },
//     and the `user` record holding the `tool_result` block with the same `tool_use_id` (and, when it says so through
//     `sourceToolAssistantUUID`, answering that very assistant record);
//   - for a delegation: the result's top-level `toolUseResult.agentId`, the only link from a parent to a child;
//   - for a child: `subagents/agent-<agentId>.jsonl` whose conversation records all say `isSidechain: true` and that
//     `agentId`, and `agent-<agentId>.meta.json` (when present) whose `toolUseId` is the spawning call and whose
//     `parentAgentId` is the spawning agent (absent for the main session);
//   - for how a child ended: `is_error` on the result, `toolUseResult.status`, and the harness's own
//     `<task-notification>` (a `user` record with origin.kind "task-notification", or a `queued_command` attachment),
//     read only up to its `<summary>`/`<result>` part, naming that agent and, when it does, that call.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const ROOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{6,63}$/
const TOOL_ID = /^[A-Za-z0-9_-]{1,128}$/
const PR_KEY = /^[a-zA-Z0-9-]{1,39}\/[\w.-]{1,100}#[1-9]\d{0,9}$/

export const MAX_CHILDREN = 128
export const MAX_DEPTH = 8
export const MAX_PRS = 128
// Agents read in one walk, answers to a bad parent claim included: bounds the work however the tree is shaped.
const MAX_READS = 2 * MAX_CHILDREN
export const MAX_ROOT_BYTES = 64 * 1024 * 1024
export const MAX_CHILD_BYTES = 16 * 1024 * 1024
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_META_BYTES = 64 * 1024
const MAX_COMMAND = 64 * 1024
const MAX_OUTPUT = 1024 * 1024

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v)
const within = (base, path) => {
  const r = relative(resolve(base), resolve(path))
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r))
}
const iso = ms => (Number.isFinite(ms) && ms > 946_684_800_000 && ms < 4_102_444_800_000 ? new Date(ms).toISOString() : undefined)
const text = content =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.filter(p => p?.type === "text" && typeof p.text === "string").map(p => p.text).join("\n")
    : ""

// "ok" for a real folder, "missing" when it is not there, "unsafe" for a link or anything else.
function folder(path) {
  try {
    const st = lstatSync(path)
    return st.isDirectory() && !st.isSymbolicLink() ? "ok" : "unsafe"
  } catch (e) {
    return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? "missing" : "unsafe"
  }
}

// A regular file that is no link, opened without following one and read whole, to at most `max` bytes. With `base`,
// its real location must also lie inside that folder. { text, bytes } or { error: "missing" | "unsafe" | "large" | "unavailable" }.
function readRegular(path, max, base) {
  let fd
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile()) return { error: "unsafe" }
    if (st.size > max) return { error: "large" }
    if (base && !within(base, realpathSync(path))) return { error: "unsafe" }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const open = fstatSync(fd)
    if (!open.isFile() || open.ino !== st.ino || open.dev !== st.dev) return { error: "unsafe" }
    // A transcript still being written is read as far as it was when it was checked; a cut last line is not JSON and is skipped.
    const buffer = Buffer.alloc(st.size)
    let length = 0
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, length)
      if (n === 0) break
      length += n
    }
    return { text: buffer.toString("utf8", 0, length), bytes: length }
  } catch (e) {
    return { error: e?.code === "ENOENT" || e?.code === "ENOTDIR" ? "missing" : "unavailable" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// The manifest beside a child: absent in older versions ({}), else what it says. Anything unreadable is a refusal.
function readMeta(path, base) {
  const read = readRegular(path, MAX_META_BYTES, base)
  if (read.error === "missing") return {}
  if (read.error) return { refused: true }
  try {
    const meta = JSON.parse(read.text)
    if (!isObject(meta)) return { refused: true }
    return {
      refused: meta.isFork === true || meta.agentType === "fork",
      toolUseId: typeof meta.toolUseId === "string" ? meta.toolUseId : undefined,
      parentAgentId: typeof meta.parentAgentId === "string" ? meta.parentAgentId : undefined,
    }
  } catch {
    return { refused: true }
  }
}

// A manifest, when there is one, must name this call and this parent. Without one only the main session may be it.
const consistent = (meta, tool, parent) => (meta.toolUseId === undefined || meta.toolUseId === tool) && meta.parentAgentId === parent

// Only the harness-written head of a notification counts: its status comes before the child's own summary and result.
const NOTE_OUTCOME = new Map([["completed", "completed"], ["failed", "failed"], ["error", "failed"]])
const SYNC_OUTCOME = new Map([["completed", "completed"], ["success", "completed"], ["failed", "failed"], ["error", "failed"]])
function notification(raw) {
  if (typeof raw !== "string" || !raw.startsWith("<task-notification>")) return
  const stops = ["<result>", "<summary>"].map(t => raw.indexOf(t)).filter(i => i >= 0)
  const head = raw.slice(0, Math.min(4096, ...stops))
  const tag = name => head.match(new RegExp(`<${name}>\\s*([^<\\s]{1,128})\\s*</${name}>`))?.[1]
  const agent = tag("task-id")
  if (!agent || !AGENT_ID.test(agent)) return
  const tool = tag("tool-use-id")
  return { agent, tool: tool && TOOL_ID.test(tool) ? tool : undefined, status: tag("status") }
}

// What one tool result says, reduced to what the callers need.
function answer(use, block, tur) {
  const isError = block.is_error === true
  if (use.name !== "Bash") {
    if (!tur || tur.agentId === undefined) return { isError }
    if (typeof tur.agentId !== "string" || !AGENT_ID.test(tur.agentId)) return { malformed: true }
    return { isError, agent: tur.agentId, status: typeof tur.status === "string" ? tur.status : undefined }
  }
  const shown = text(block.content)
  const output = typeof tur?.stdout === "string" ? tur.stdout : shown
  // A command still running in the background, one that was interrupted, or output kept in a side file is not complete.
  const partial = typeof tur?.backgroundTaskId === "string" || tur?.interrupted === true ||
    typeof tur?.persistedOutputPath === "string" || shown.slice(0, 512).includes("<persisted-output>")
  const code = isError ? Number(/^Exit code (\d{1,3})\b/.exec(shown)?.[1]) : 0
  return { exit: code > 0 ? code : isError ? 1 : 0, output: output.slice(0, MAX_OUTPUT), truncated: partial || output.length > MAX_OUTPUT }
}

function recognise(out, creation, command, given) {
  if (command.length > MAX_COMMAND) return
  let found
  try {
    found = creation({ command, output: given.output, exit: given.exit, truncated: given.truncated })
  } catch {
    found = { ambiguous: true }
  }
  if (found === undefined || found === null) return
  if (isObject(found) && typeof found.key === "string" && PR_KEY.test(found.key)) {
    if (out.prs.length < MAX_PRS) out.prs.push(found.key)
    else out.truncated = true
  } else {
    out.ambiguous++
  }
}

// One pass over one transcript. `agent` is set for a child's file, `stem` is the main session's id. Returns
// { problem } when the file is not what it should be, else what it holds: PR keys, delegation claims (the agent, the
// call that made it, how it ended), how many records it has and its first and last time.
function extract(source, { agent, stem, cwd, creation }) {
  const out = { prs: [], claims: [], ambiguous: 0, excluded: 0, truncated: false, created: undefined, updated: undefined, records: 0 }
  const uses = new Map()
  const results = new Map()
  const conflicts = new Set()
  const notes = new Map()
  let moved = false
  const note = n => {
    if (!n) return
    const prior = notes.get(n.agent)
    if (!prior) notes.set(n.agent, n)
    else if (prior.status !== n.status || prior.tool !== n.tool) notes.set(n.agent, { agent: n.agent })
  }

  for (const line of source.split("\n")) {
    if (!line) continue
    let r
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(r)) continue
    if (r.type === "fork-context-ref" || isObject(r.forkedFrom)) return { problem: "fork" }
    if (r.type === "attachment") {
      const a = r.attachment
      if (isObject(a) && a.type === "queued_command" && a.commandMode === "task-notification") note(notification(a.prompt))
      continue
    }
    if (r.type !== "user" && r.type !== "assistant") continue

    if (agent) {
      if (r.isSidechain !== true || r.agentId !== agent) return { problem: "mismatch" }
    } else if (r.isSidechain === true) {
      if (out.records === 0) return { problem: "child" }
      continue
    } else if ((typeof r.sessionId === "string" && r.sessionId !== stem) || (typeof r.session_id === "string" && r.session_id !== stem)) {
      return { problem: "fork" }
    }
    if (typeof r.cwd !== "string" || !within(cwd, r.cwd)) {
      moved = true
      continue
    }
    out.records++
    const at = Date.parse(r.timestamp)
    if (iso(at)) {
      out.created = Math.min(out.created ?? at, at)
      out.updated = Math.max(out.updated ?? at, at)
    }

    const content = r.message?.content
    if (r.type === "user" && r.origin?.kind === "task-notification") note(notification(content))
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!isObject(block)) continue
      if (r.type === "assistant" && block.type === "tool_use") {
        const command = block.input?.command
        const wanted = block.name === "Agent" || block.name === "Task" || (block.name === "Bash" && typeof command === "string")
        if (typeof block.id !== "string" || !TOOL_ID.test(block.id) || !wanted) continue
        const use = { name: block.name, command: block.name === "Bash" ? command : undefined, uuid: typeof r.uuid === "string" ? r.uuid : undefined }
        const prior = uses.get(block.id)
        if (!prior) uses.set(block.id, use)
        else if (prior.name !== use.name || prior.command !== use.command) conflicts.add(block.id)
      } else if (r.type === "user" && block.type === "tool_result") {
        const id = block.tool_use_id
        const use = uses.get(id)
        if (!use) continue
        if (typeof r.sourceToolAssistantUUID === "string" && use.uuid && r.sourceToolAssistantUUID !== use.uuid) {
          conflicts.add(id)
          continue
        }
        const given = answer(use, block, isObject(r.toolUseResult) ? r.toolUseResult : undefined)
        const signature = JSON.stringify(given)
        const prior = results.get(id)
        if (!prior) results.set(id, { use, given, signature })
        else if (prior.signature !== signature) conflicts.add(id)
      }
    }
  }
  if (moved) out.excluded++
  if (moved && out.records === 0) return { problem: "moved" }

  for (const [id, { use, given }] of results) {
    if (conflicts.has(id)) out[use.name === "Bash" ? "ambiguous" : "excluded"]++
    else if (use.name === "Bash") recognise(out, creation, use.command, given)
    else if (given.malformed) out.excluded++
    else if (given.agent) {
      const heard = notes.get(given.agent)
      const told = heard && (!heard.tool || heard.tool === id) ? NOTE_OUTCOME.get(heard.status) : undefined
      out.claims.push({ agent: given.agent, tool: id, outcome: given.isError ? "failed" : told ?? SYNC_OUTCOME.get(given.status) ?? "unknown" })
    }
  }
  for (const id of conflicts) if (!results.has(id)) out[uses.get(id)?.name === "Bash" ? "ambiguous" : "excluded"]++
  return out
}

// Walks the delegation tree below the main session: { createdPrs: [{ pr, via }], delegatedSessions: [{ id, parentId,
// createdAt?, updatedAt?, outcome }], truncated, ambiguous, excluded, unavailable, isChild? }.
//   - A child counts only through a verified link: the parent's own Agent call and its result's agentId, a transcript in
//     this session's subagents folder that agrees with that id, and a manifest that does not contradict the call. Nothing
//     is found by listing a folder, and a claim that fails this never blocks the real parent.
//   - Cycles and repeats are skipped. Two different claims that both fit one child leave no one to trust: the child and
//     everything below it are dropped. At most MAX_CHILDREN agents, MAX_DEPTH levels and MAX_PRS creations; anything
//     beyond sets `truncated` instead of being dropped silently.
//   - `ambiguous` counts creations that could not be told apart from something else; `excluded` the claims, forks, links
//     and files that were not confirmed; `unavailable` what could not be read. They stay on this computer.
//   - `isChild` is true, with nothing else, when the transcript is a child's or a fork's own: it is never a root.
// `creation({ command, output, exit, truncated })` is the shared recogniser: { key } | { ambiguous: true } | undefined.
export async function collectClaudeEvidence({ transcriptPath, sessionId, cwd, creation } = {}) {
  const empty = { createdPrs: [], delegatedSessions: [], truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }
  try {
    if (typeof transcriptPath !== "string" || transcriptPath.includes("\0") || !isAbsolute(transcriptPath) || !transcriptPath.endsWith(".jsonl") ||
        typeof cwd !== "string" || !isAbsolute(cwd) || typeof creation !== "function") {
      return { ...empty, unavailable: 1 }
    }
    const stem = basename(transcriptPath).slice(0, -".jsonl".length)
    const projectDir = dirname(transcriptPath)
    if (stem.startsWith("agent-") || projectDir.split(/[\\/]/).includes("subagents")) return { ...empty, isChild: true }
    if (!ROOT_ID.test(stem) || sessionId !== stem) return { ...empty, excluded: 1 }

    const rootRead = readRegular(transcriptPath, MAX_ROOT_BYTES)
    if (rootRead.error) return { ...empty, [rootRead.error === "unsafe" ? "excluded" : "unavailable"]: 1 }
    const root = extract(rootRead.text, { stem, cwd, creation })
    if (root.problem === "child" || root.problem === "fork") return { ...empty, isChild: true }
    if (root.problem) return { ...empty, excluded: 1 }

    const found = new Map()
    const nodes = new Map()
    const asked = new Set()
    const claimed = new Map()
    const blocked = new Set()
    const totals = { truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }
    const sessionDir = join(projectDir, stem)
    const subagents = join(sessionDir, "subagents")
    const where = [folder(projectDir), folder(sessionDir), folder(subagents)]
    let projectReal
    try {
      projectReal = where[0] === "ok" ? realpathSync(projectDir) : undefined
    } catch {
      projectReal = undefined
    }
    let bytes = rootRead.bytes

    // The child's manifest and transcript, checked against the claim: { entry, meta }, or why not, counted.
    function load(child, tool, parent) {
      if (!projectReal || where.includes("unsafe")) return void totals.excluded++
      if (where.includes("missing")) return void totals.unavailable++
      const meta = readMeta(join(subagents, `agent-${child}.meta.json`), projectReal)
      if (meta.refused || !consistent(meta, tool, parent)) return void totals.excluded++
      const read = readRegular(join(subagents, `agent-${child}.jsonl`), MAX_CHILD_BYTES, projectReal)
      if (read.error) return void totals[read.error === "unsafe" ? "excluded" : "unavailable"]++
      bytes += read.bytes
      const entry = extract(read.text, { agent: child, cwd, creation })
      if (entry.problem) return void totals.excluded++
      if (entry.records === 0) return void totals.unavailable++
      return { entry, meta }
    }

    async function scan(id, entry, path) {
      totals.ambiguous += entry.ambiguous
      totals.excluded += entry.excluded
      if (entry.truncated) totals.truncated = true
      for (const key of entry.prs) {
        if (found.has(key)) {
          // Repeated tool results in one session are one receipt. Two distinct creators are not a tie to break.
          const prior = found.get(key)
          if (prior && prior.at(-1) !== path.at(-1)) {
            found.set(key, null)
            totals.ambiguous++
          }
          continue
        }
        if (found.size >= MAX_PRS) totals.truncated = true
        else found.set(key, path)
      }
      for (const claim of entry.claims) {
        const child = claim.agent
        if (child === stem || child === id || path.includes(child)) continue
        const parent = id === stem ? undefined : id
        const signature = `${id}|${claim.tool}`
        const prior = claimed.get(child)
        if (prior) {
          if (prior.meta && !consistent(prior.meta, claim.tool, parent)) {
            totals.excluded++
          } else if (!prior.from.has(signature)) {
            prior.from.add(signature)
            blocked.add(child)
            totals.excluded++
          }
          continue
        }
        if (asked.has(`${signature}|${child}`)) continue
        if (path.length >= MAX_DEPTH || nodes.size >= MAX_CHILDREN || asked.size >= MAX_READS || bytes >= MAX_TOTAL_BYTES) {
          totals.truncated = true
          continue
        }
        asked.add(`${signature}|${child}`)
        const loaded = load(child, claim.tool, parent)
        if (!loaded) continue
        claimed.set(child, { from: new Set([signature]), meta: loaded.meta })
        nodes.set(child, {
          id: child, parentId: id,
          ...(iso(loaded.entry.created) && { createdAt: iso(loaded.entry.created) }),
          ...(iso(loaded.entry.updated) && { updatedAt: iso(loaded.entry.updated) }),
          outcome: claim.outcome,
        })
        await scan(child, loaded.entry, [...path, child])
      }
    }
    await scan(stem, root, [])

    const dropped = new Set(blocked)
    for (const node of nodes.values()) if (dropped.has(node.parentId)) dropped.add(node.id)
    return {
      createdPrs: [...found].filter(([, via]) => via !== null && !via.some(v => dropped.has(v))).map(([pr, via]) => ({ pr, via })),
      delegatedSessions: [...nodes.values()].filter(node => !dropped.has(node.id)),
      ...totals,
    }
  } catch {
    return { ...empty, unavailable: 1 }
  }
}
