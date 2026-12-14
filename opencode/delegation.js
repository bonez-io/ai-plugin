// Inspect local tool receipts and the harness's own parent links, never transcript prose. What leaves this module:
// repository-qualified PR keys with the path of delegated session IDs that created them, and one record per verified
// delegated session (its ID, its immediate parent's ID, ISO timestamps and a three-word outcome). No title, prompt,
// command, tool output, directory or child transcript is ever returned.
const SESSION = /^ses_[A-Za-z0-9]{20,40}$/
const URL_LINE = /^https:\/\/github\.com\/([a-zA-Z0-9-]{1,39}\/[\w.-]{1,100})\/pull\/([1-9]\d{0,9})\r?$/gm
const CREATE = /\bgh\s+pr\s+create\b/

export const MAX_CHILDREN = 128
export const MAX_DEPTH = 8
export const MAX_PRS = 128
// Sessions read in one walk, answers to a bad parent claim included: bounds the work however the tree is shaped.
const MAX_READS = 2 * MAX_CHILDREN

// Only a completed, explicit-repository `gh pr create` whose output holds exactly one matching pull request URL is a
// creation: { key }. A creation that cannot be told apart from something else (no explicit repository, shell
// operators, truncated or mismatching output) is { ambiguous }, counted and never reported. A command that failed, a
// dry run, a view or a pasted URL is not a creation at all.
function creation(state) {
  if (state.metadata?.exit !== 0) return
  const command = state.input?.command
  if (typeof command !== "string" || !CREATE.test(command) || /--dry-run/.test(command)) return
  const ambiguous = { ambiguous: true }
  if (state.metadata.truncated || !Array.isArray(state.content)) return ambiguous
  const match = command.match(/(?:^|&&|;|\n)\s*gh\s+pr\s+create\s+([^\n]*)$/)
  if (!match || /[;`]|&&|\$\(/.test(match[1]) ||
      (match[1].includes("|") && !/^[^|]*\|\s*tail\s+-(?:n\s+)?[1-9]\d*\s*$/.test(match[1]))) return ambiguous
  const repo = match[1].match(/(?:^|\s)(?:--repo|-R)[ =]([\w.-]+\/[\w.-]+)(?:\s|$)/)?.[1]
  if (!repo) return ambiguous
  const output = state.content.filter(p => p.type === "text").map(p => p.text).join("\n")
  const hits = [...output.matchAll(URL_LINE)]
  if (hits.length !== 1 || hits[0][1].toLowerCase() !== repo.toLowerCase()) return ambiguous
  return { key: `${hits[0][1]}#${hits[0][2]}` }
}

// What the parent's tool call says, and what the harness itself recorded for the child session (`info.outcome`).
const OUTCOMES = { completed: "completed", error: "failed" }
const RECORDED = { succeeded: "completed", failed: "failed" }

// Cache identifiers only. Long-lived root sessions can have dozens of children;
// one completed turn should not reload every unchanged child's full context.
function identifiers(records) {
  const prs = [], children = new Map()
  let ambiguous = 0
  if (records.some(m => m.type === "location-switched")) return { prs, children: [], ambiguous }
  for (const m of records) {
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (p.type !== "tool") continue
      if (p.name === "shell" && p.state?.status === "completed") {
        const found = creation(p.state)
        if (found?.key && prs.length < MAX_PRS) prs.push(found.key)
        else if (found?.ambiguous) ambiguous++
      }
      const child = p.state?.metadata?.sessionID
      if (p.name === "subagent" && typeof child === "string" && SESSION.test(child)) {
        children.set(child, OUTCOMES[p.state.status] ?? "unknown")
      }
    }
  }
  return { prs, children: [...children].map(([id, outcome]) => ({ id, outcome })), ambiguous }
}

const iso = ms => {
  const date = Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined
}

// Walks the delegation tree below `root`: { createdPrs: [{ pr, via }], delegatedSessions: [{ id, parentId, createdAt?,
// updatedAt?, outcome }], truncated, ambiguous }.
//   - A child counts only when the harness itself says so: it exists, names its parent, is no fork, and shares the
//     root's directory and project. A claim in a transcript that fails this is ignored; it never blocks the real parent.
//   - Cycles and repeats are skipped. At most MAX_CHILDREN sessions, MAX_DEPTH levels and MAX_PRS creations;
//     anything beyond sets `truncated` instead of being dropped silently.
//   - `ambiguous` counts creations that could not be told apart from something else; `excluded` the child claims the
//     harness did not confirm; `unavailable` the children that could not be read. They stay on this computer.
export async function delegation(root, messages, readChild, cache) {
  const found = new Map()
  const nodes = new Map()
  const asked = new Set()
  const result = { truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }
  async function scan(id, entry, path) {
    result.ambiguous += entry.ambiguous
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
    for (const { id: child, outcome } of entry.children) {
      if (!readChild || child === root.id || nodes.has(child) || asked.has(`${id}>${child}`)) continue
      if (path.length >= MAX_DEPTH || nodes.size >= MAX_CHILDREN || asked.size >= MAX_READS) {
        result.truncated = true
        continue
      }
      asked.add(`${id}>${child}`)
      try {
        const out = await readChild(child)
        const info = out?.info
        if (!info) {
          result.unavailable++
          continue
        }
        if (info.id !== child || info.parentID !== id || info.fork ||
            info.location?.directory !== root.location.directory || info.projectID !== root.projectID) {
          result.excluded++
          continue
        }
        nodes.set(child, {
          id: child, parentId: id,
          ...(iso(info.time?.created) && { createdAt: iso(info.time.created) }),
          ...(iso(info.time?.updated) && { updatedAt: iso(info.time.updated) }),
          outcome: RECORDED[info.outcome] ?? outcome,
        })
        const updated = info.time?.updated
        let known = cache?.get(child)
        if (!updated || known?.updated !== updated) {
          known = { updated, ...identifiers(await out.readMessages()) }
          if (cache && updated) {
            if (cache.size >= 256) cache.delete(cache.keys().next().value)
            cache.set(child, known)
          }
        }
        await scan(child, known, [...path, child])
      } catch {
        // A deleted or unavailable child must not prevent saving the main conversation.
        result.unavailable++
      }
    }
  }
  await scan(root.id, identifiers(messages), [])
  return {
    createdPrs: [...found].filter(([, via]) => via !== null).map(([pr, via]) => ({ pr, via })),
    delegatedSessions: [...nodes.values()],
    ...result,
  }
}

export async function createdPrs(...args) {
  return (await delegation(...args)).createdPrs
}
